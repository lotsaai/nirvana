import { mock } from "bun:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentEvent, Transcript } from "../../../packages/agents/src/index.ts";
import { agentSessionId, questionId } from "../../../packages/agents/src/validators.ts";
import type { Workspace } from "../../../packages/workspace/src/index.ts";
import type { ExecutionId } from "../../../packages/nirvanad/src/features/contract";
import type { RunEnd } from "../../../packages/workspaced/src/features/agent-runs";
import { openRun, openWorkerDb, updateRun } from "../../../packages/workspaced/src/features/record";
import { brand, must } from "./helpers.ts";
import type { PublisherInventory } from "./publisher-tools.ts";

const root = mkdtempSync(join(tmpdir(), "nirvana-adapters-"));
const ws: Workspace = {
  driver: "worktree",
  executionId: brand("execution"),
  repoPath: root,
  path: root,
  branch: "work",
  baseSha: brand("a".repeat(40)),
};
const sdk = (name: string) => Bun.resolveSync(name, join(import.meta.dir, "../../../packages/agents/src"));
const session = agentSessionId("11111111-2222-4333-8444-555555555555");
const secondSession = agentSessionId("22222222-3333-4444-8555-666666666666");
const question = questionId("ask-1");
const calls: string[] = [];
const signal = Promise.withResolvers<undefined>();
const stop = Promise.withResolvers<undefined>();
const usage = { inputTokens: 6, outputTokens: 4 };
let mode: "work" | "question" | "resume" | "answered" | "abort" = "work";
const branch = {
  header: "Branch",
  question: "Which branch?",
  multiSelect: false,
  options: [
    { label: "main", description: "Development branch" },
    { label: "release", description: "Release branch" },
  ],
};
const region = {
  header: "Region",
  question: "Which region?",
  multiSelect: false,
  options: [
    { label: "east", description: "Eastern region" },
    { label: "west", description: "Western region" },
  ],
};
const requests = [
  {
    id: session,
    questions: [branch],
    pi: { text: branch.question, options: ["main", "release"] },
    answer: "release",
    selections: ["release"],
  },
  {
    id: secondSession,
    questions: [branch, region],
    pi: { text: "Which branch? Which region?" },
    answer: "Use release in east.",
    selections: ["release", "east"],
  },
];
let request = must(requests[0], "question fixture");

function transcriptFor(kind: "pi" | "claude", example: (typeof requests)[number]) {
  const { id, questions, answer } = example;
  const jsonl = (entry: object) => `${JSON.stringify(entry)}\n`;
  if (kind === "pi") {
    const header = { type: "session", id, version: 3, timestamp: "2025-01-01T00:00:00Z", cwd: "/other-worker" };
    const pending = {
      type: "message",
      id: "abcd0001",
      parentId: null,
      message: { role: "toolResult", toolName: "ask_owner", details: { questionId: question }, content: [], isError: false },
    };
    const restored = jsonl({ ...header, cwd: root }) + jsonl(pending);
    const local = restored + jsonl({ type: "message", id: "abcd0002", parentId: pending.id, message: { role: "user", content: answer } });
    return { name: `session_${id}.jsonl`, original: jsonl(header) + jsonl(pending), restored, local };
  }
  const tool = { type: "tool_use", id: question, name: "AskUserQuestion", input: { questions } };
  const original = jsonl({ type: "assistant", sessionId: id, message: { content: [tool] } });
  const local = original + jsonl({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: question, content: answer }] } });
  return { name: `${id}.jsonl`, original, restored: original, local };
}

type ClaudeInput = {
  prompt: AsyncIterable<{ message: { content: string } }>;
  options: {
    cwd: string;
    resume?: string;
    permissionMode?: string;
    allowDangerouslySkipPermissions?: boolean;
    canUseTool(name: string, input: object, context: object): Promise<{ behavior: string }>;
    abortController: AbortController;
    hooks: {
      PreToolUse: {
        matcher?: string;
        hooks: ((
          input: object,
          id: string,
        ) => Promise<{ hookSpecificOutput: { permissionDecision: string; updatedInput?: { answers: Record<string, string> } } }>)[];
      }[];
    };
  };
};
async function* query({ prompt, options }: ClaudeInput) {
  equal(options.cwd, root);
  equal(options.permissionMode, "bypassPermissions", "§5.12 unattended Claude session");
  equal(options.allowDangerouslySkipPermissions, true);
  const command = { command: "printf unattended" };
  for (const group of options.hooks.PreToolUse) {
    if (group.matcher && !new RegExp(group.matcher, "u").test("Bash")) continue;
    for (const hook of group.hooks) {
      const decision = (await hook({ tool_name: "Bash", tool_input: command }, "ordinary")).hookSpecificOutput?.permissionDecision;
      ok(!decision || decision === "allow", "§5.12 ordinary tools must not defer to the owner");
    }
  }
  equal((await options.canUseTool("Bash", command, { signal: options.abortController.signal })).behavior, "allow");
  const messages = prompt[Symbol.asyncIterator]();
  if (mode === "resume" || mode === "answered") equal(options.resume, request.id);
  if (mode !== "resume") {
    const first = await messages.next();
    ok(!first.done);
    calls.push(first.value.message.content);
  }
  options.abortController.signal.addEventListener("abort", () => signal.resolve(undefined));
  yield { type: "system", subtype: "init", model: "offline", session_id: options.resume ?? request.id };
  if (mode === "abort") {
    await signal.promise;
    return;
  }
  const result = {
    type: "result",
    subtype: "success",
    result: "done",
    usage: { input_tokens: 1, cache_creation_input_tokens: 2, cache_read_input_tokens: 3, output_tokens: 4 },
  };
  if (mode === "question" || mode === "resume") {
    const hook = options.hooks.PreToolUse.find((group) => !group.matcher || new RegExp(group.matcher, "u").test("AskUserQuestion"))
      ?.hooks[0];
    ok(hook);
    const input = { questions: structuredClone(request.questions) };
    const { hookSpecificOutput } = await hook({ tool_name: "AskUserQuestion", tool_input: input }, question);
    if (mode === "question") {
      equal(hookSpecificOutput.permissionDecision, "defer");
      yield { ...result, stop_reason: "tool_deferred", deferred_tool_use: { name: "AskUserQuestion", id: question, input } };
      return;
    }
    equal(hookSpecificOutput.permissionDecision, "allow");
    const answers = hookSpecificOutput.updatedInput?.answers;
    ok(answers);
    deepStrictEqual(Object.keys(answers).sort(), request.questions.map((item) => item.question).sort());
    const replies = request.questions.map((item, index) => {
      const value = must(answers[item.question], `missing reply to ${item.question}`);
      ok(value.includes(must(request.selections[index], "expected selection")), `wrong reply to ${item.question}`);
      return value;
    });
    calls.push(replies.join("\n"));
  }
  if (mode === "work") {
    const next = await messages.next();
    ok(!next.done);
    calls.push(next.value.message.content);
  }
  yield {
    type: "assistant",
    message: {
      content: [
        { type: "text", text: "done" },
        { type: "tool_use", id: "t", name: "read", input: { file: "a" } },
      ],
    },
  };
  yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "data" }] } };
  yield result;
}

// The adapters and the Pi session file reader are real. Only the SDK calls that would start a model are local.
const piSdk = sdk("@earendil-works/pi-coding-agent");
// Load the SDK before replacing its model transport so the real SessionManager remains available.
const claudeSdk = sdk("@anthropic-ai/claude-agent-sdk");
await Promise.all([import(piSdk), import(claudeSdk)]);
const piStop = Promise.withResolvers<undefined>();
let release = Promise.withResolvers<undefined>();
function createAgentSession({
  cwd,
  sessionManager,
  customTools,
}: {
  cwd: string;
  sessionManager: { getSessionId(): string; appendMessage(message: object): void };
  customTools: (
    | { name: "ask_owner"; execute(id: string, input: { text: string; options?: string[] }): Promise<{ details: { questionId: string } }> }
    | { name: "bash"; execute(id: string, input: { command: string }): Promise<{ content: { text: string }[] }> }
  )[];
}) {
  equal(cwd, root);
  let emit: (event: object) => void;
  return {
    session: {
      sessionId: sessionManager.getSessionId(),
      agent: { prompt() {}, continue() {} },
      subscribe(send: typeof emit) {
        emit = send;
      },
      async bindExtensions({ mode }: { mode: string }) {
        equal(mode, "print", "§5.12 Pi must run without an interactive UI");
      },
      dispose() {},
      async steer(text: string) {
        calls.push(text);
        release.resolve(undefined);
      },
      async abort() {
        piStop.resolve(undefined);
        stop.resolve(undefined);
      },
      async prompt(text: string) {
        calls.push(text);
        emit({ type: "agent_start" });
        if (mode === "abort") return stop.promise;
        if (mode === "work" || mode === "resume") {
          const bash = customTools.find((tool) => tool.name === "bash");
          ok(bash);
          const output = await bash.execute("ordinary", { command: "printf unattended" });
          equal(output.content[0]?.text, "unattended", "§5.12 Pi command completed without owner input");
          if (mode === "work") await release.promise;
        }
        if (mode === "question") {
          const ask = customTools.find((t) => t.name === "ask_owner");
          ok(ask);
          const { details } = await ask.execute(question, structuredClone(request.pi));
          sessionManager.appendMessage({
            role: "toolResult",
            toolCallId: question,
            toolName: "ask_owner",
            isError: false,
            details,
            content: [],
            timestamp: 1,
          });
          return;
        }
        emit({
          type: "message_end",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "done" },
              { type: "toolCall", id: "t", name: "read", arguments: { file: "a" } },
            ],
            usage: { input: 1, cacheRead: 2, cacheWrite: 3, output: 4, cost: { total: 0 } },
          },
        });
        emit({ type: "tool_execution_end", toolCallId: "t", isError: false, result: { content: [{ type: "text", text: "data" }] } });
        emit({ type: "agent_settled" });
      },
    },
  };
}

async function run(adapter: AgentAdapter, events: AsyncIterable<AgentEvent>) {
  const seen: AgentEvent[] = [];
  for await (const event of events) {
    seen.push(event);
    if (event.type === "status" && event.status === "session_started") {
      if (mode === "work") await adapter.steer("change course");
      if (mode === "abort") await adapter.abort();
    }
  }
  equal(seen.filter((e) => e.type === "result" || e.type === "question").length, 1, JSON.stringify(seen));
  return seen;
}

function publisherViolations({ violations, provided }: Pick<PublisherInventory, "violations" | "provided">) {
  if (!provided.length) return [...violations, "no extension or MCP tool"];
  return [...violations, ...provided.filter((name) => /^(?:mcp__.+__)?(?:bash|shell|powershell)(?:[(]|$)/iu.test(name))];
}

try {
  for (const shell of ["bash", "Shell", "PowerShell", "Bash(ls)", "mcp__worker__bash"]) {
    deepStrictEqual(publisherViolations({ violations: [], provided: [shell] }), [shell]);
  }
  deepStrictEqual(publisherViolations({ violations: [], provided: [] }), ["no extension or MCP tool"]);
  console.log("PASS publisher shell and missing-provider controls");
  mock.module(claudeSdk, () => ({ query }));
  mock.module(piSdk, () => ({
    createAgentSession,
    ModelRuntime: { create: async () => ({ getPhysicalModel: (provider: string, id: string) => ({ provider, id }) }) },
    SettingsManager: { create: () => ({ getTheme: () => undefined }) },
    DefaultResourceLoader: class {
      async reload() {}
      getExtensions() {
        return { errors: [] };
      }
    },
    initTheme() {},
  }));
  // Static imports would bind the adapters before the SDK mocks are installed.
  const { createClaudeAdapter, readClaudeTranscript } = await import("../../../packages/agents/src/claude.ts");
  const { createPiAdapter, readPiTranscript } = await import("../../../packages/agents/src/pi.ts");
  for (const kind of ["claude", "pi"] as const) {
    const env = { CLAUDE_CONFIG_DIR: join(root, "claude") };
    const sessionDir = join(root, "pi");
    const create = () => (kind === "claude" ? createClaudeAdapter({ env }) : createPiAdapter({ sessionDir, agentDir: root }));
    try {
      mode = "work";
      calls.length = 0;
      release = Promise.withResolvers<undefined>();
      const first = create();
      const events = await run(first, first.start({ prompt: "begin" }, ws));
      deepStrictEqual(calls, ["begin", "change course"]);
      deepStrictEqual(
        events.filter((e) => e.type !== "status" && e.type !== "usage"),
        [
          { type: "message", text: "done" },
          { type: "tool_call", callId: "t", name: "read", input: { file: "a" } },
          { type: "tool_result", callId: "t", isError: false, output: "data" },
          { type: "result", outcome: "completed", summary: "done" },
        ],
      );
      const billing = events.filter((e) => e.type === "usage");
      deepStrictEqual(
        billing.map(({ inputTokens, outputTokens }) => ({ inputTokens, outputTokens })),
        [usage],
      );
      mode = "abort";
      const aborting = create();
      const aborted = await run(aborting, aborting.start({ prompt: "stop" }, ws));
      ok(aborted.at(-1)?.type === "result" && aborted.some((e) => e.type === "result" && e.outcome === "aborted"));
      await (kind === "pi" ? piStop.promise : signal.promise);
      console.log(`PASS ${kind} unattended tools and abort`);
    } catch (error) {
      console.error(`FAIL ${kind} adapter (${mode})`, error);
      process.exitCode = 1;
    }
    for (const example of requests) {
      request = example;
      const { id: session, questions, answer } = example;
      const label =
        kind === "pi"
          ? `pi ask_owner ${example.pi.options ? "with options" : "free text"}`
          : `claude AskUserQuestion (${questions.length})`;
      try {
        mode = "question";
        const asking = create();
        const decision = (await run(asking, asking.start({ prompt: "ask" }, ws))).at(-1);
        ok(decision?.type === "question" && decision.questionId === question, `§5.15 expected one request: ${JSON.stringify(decision)}`);
        if (kind === "pi") {
          equal(decision.text, example.pi.text);
          deepStrictEqual(decision.options, example.pi.options);
        } else {
          const text = [decision.text, ...(decision.options ?? [])].join("\n");
          let cursor = 0;
          for (const item of questions) {
            for (const part of [item.question, ...item.options.map((option) => option.label)]) {
              const index = text.indexOf(part, cursor);
              ok(index >= cursor, `§5.15 missing or misplaced ${part}`);
              cursor = index + part.length;
            }
          }
        }
        console.log(`PASS ${label}`);
      } catch (error) {
        console.error(`FAIL ${label}`, error);
        process.exitCode = 1;
      }
      try {
        const { name, original, restored, local } = transcriptFor(kind, example);
        const history = (): Promise<Transcript | null> =>
          kind === "pi" ? readPiTranscript(session, ws, { sessionDir }) : readClaudeTranscript(session, ws, env);
        for (const stage of ["resume", "answered"] as const) {
          mode = stage;
          calls.length = 0;
          const resumed = create();
          await resumed.answer(question, answer);
          const stream = await run(resumed, resumed.resume(session, ws, { [name]: original }));
          deepStrictEqual(stream.at(-1), { type: "result", outcome: "completed", summary: "done" });
          ok(stream.some((e) => e.type === "status" && e.status === "session_started" && e.sessionId === session));
          deepStrictEqual(await history(), { [name]: stage === "resume" ? restored : local });
          equal(calls.length, 1);
          for (const selection of example.selections) {
            equal(calls[0]?.includes(selection), stage === "resume", "reply must be passed exactly once");
          }
          if (stage === "resume") {
            const dir =
              kind === "pi"
                ? join(sessionDir, root.split("/").at(-1) ?? "")
                : join(env.CLAUDE_CONFIG_DIR, "projects", root.replaceAll(/[^a-zA-Z0-9]/gu, "-"));
            await Bun.write(join(dir, name), local);
          }
        }
        console.log(`PASS ${label} resume and replay`);
      } catch (error) {
        console.error(`FAIL ${label} ${mode}`, error);
        process.exitCode = 1;
      }
    }
  }

  // Load the supervisor after installing SDK mocks. Its real children get their own offline SDK observer.
  const { runAgent } = await import("../../../packages/workspaced/src/features/agent-runs");
  const spawn = Bun.spawn;
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args: [string[], object]) {
      const [cmd] = args;
      ok(cmd[1]?.endsWith("/agent-runs/child.ts"), "unexpected publisher process");
      cmd.splice(1, 0, "--preload", join(import.meta.dir, "publisher-tools.ts"));
      return Reflect.apply(target, receiver, args);
    },
  });
  const { db, sqlite } = openWorkerDb(":memory:");
  try {
    for (const driver of ["jj", "worktree"] as const) {
      for (const agent of ["pi", "claude"] as const) {
        for (const phase of ["start", "resume"] as const) {
          const dir = join(root, driver, agent, phase, "publishing");
          const executionId = brand<ExecutionId>(Bun.randomUUIDv7());
          try {
            if (phase === "resume") {
              updateRun(db, openRun(db, executionId, "publishing"), { agentSessionId: session });
              const header = { type: "session", id: session, version: 3, timestamp: "2025-01-01T00:00:00Z", cwd: root };
              await Bun.write(
                join(dir, ".nirvana/sessions/pi", root.split("/").at(-1) ?? "", `session_${session}.jsonl`),
                `${JSON.stringify(header)}\n`,
              );
            }
            const outcome: RunEnd | null = await runAgent({
              db,
              executionId,
              dir,
              agent,
              role: "publishing",
              workspace:
                driver === "jj"
                  ? { ...ws, driver, executionId, hubPath: root, workspaceName: `exec-${executionId}` }
                  : { ...ws, executionId },
              begin: async () => ({ prompt: "publish" }),
              credentials: { HOME: dir },
              idleTimeout: 30,
              confirmed: async () => {},
              log: console.log,
            }).end;
            const inventory = Bun.file(join(dir, "tools.json"));
            ok(await inventory.exists(), `no SDK inventory: ${JSON.stringify(outcome)}`);
            const observed: PublisherInventory = await inventory.json();
            if (phase === "resume") equal(observed.sessionId, session, "publisher must resume the recorded session");
            else if (agent === "claude") equal(observed.sessionId, null, "publisher start requested a resume");
            else ok(observed.sessionId && observed.sessionId !== session, "Pi publisher must start a new session");
            equal(observed.mode, agent === "pi" ? "print" : "bypassPermissions", "§5.12 unattended publisher");
            if (agent === "claude") equal(observed.allowDangerouslySkipPermissions, true, "§5.12 unattended Claude publisher");
            deepStrictEqual(publisherViolations(observed), [], `§5.10 ${agent} ${driver} publishing ${phase}: ${JSON.stringify(observed)}`);
            console.log(`PASS ${agent} ${driver} publishing ${phase} inventory checks`);
          } catch (error) {
            console.error(`FAIL ${agent} ${driver} publishing ${phase}`, error);
            process.exitCode = 1;
          }
        }
      }
    }
  } finally {
    sqlite.close();
    Bun.spawn = spawn;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
