import { mock } from "bun:test";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentEvent, Transcript } from "../../../packages/agents/src/index.ts";
import { agentSessionId, questionId } from "../../../packages/agents/src/validators.ts";
import type { Workspace } from "../../../packages/workspace/src/index.ts";
import { brand } from "./helpers.ts";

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
const question = questionId("ask-1");
const answer = "keep this branch";
const calls: string[] = [];
const signal = Promise.withResolvers<undefined>();
const stop = Promise.withResolvers<undefined>();
const usage = { inputTokens: 6, outputTokens: 4 };
let mode: "work" | "question" | "resume" | "answered" | "abort" = "work";

type ClaudeInput = {
  prompt: AsyncIterable<{ message: { content: string } }>;
  options: {
    cwd: string;
    resume?: string;
    abortController: AbortController;
    hooks: {
      PreToolUse: {
        hooks: ((
          input: object,
          id: string,
        ) => Promise<{ hookSpecificOutput: { permissionDecision: string; updatedInput?: { answers: object } } }>)[];
      }[];
    };
  };
};
async function* query({ prompt, options }: ClaudeInput) {
  equal(options.cwd, root);
  const messages = prompt[Symbol.asyncIterator]();
  if (mode === "resume" || mode === "answered") equal(options.resume, session);
  if (mode !== "resume") {
    const first = await messages.next();
    ok(!first.done);
    calls.push(first.value.message.content);
  }
  options.abortController.signal.addEventListener("abort", () => signal.resolve(undefined));
  yield { type: "system", subtype: "init", model: "offline", session_id: session };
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
    const hook = options.hooks.PreToolUse[0]?.hooks[0];
    ok(hook);
    const input = { questions: [{ question: "Which?" }] };
    const { hookSpecificOutput } = await hook({ tool_input: input }, question);
    if (mode === "question") {
      equal(hookSpecificOutput.permissionDecision, "defer");
      yield { ...result, stop_reason: "tool_deferred", deferred_tool_use: { name: "AskUserQuestion", id: question, input } };
      return;
    }
    equal(hookSpecificOutput.permissionDecision, "allow");
    deepStrictEqual(hookSpecificOutput.updatedInput?.answers, { "Which?": answer });
    calls.push(answer);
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
  customTools: { name: string; execute(id: string, input: { text: string }): Promise<{ details: { questionId: string } }> }[];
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
      bindExtensions: async () => {},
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
        if (mode === "work") await release.promise;
        if (mode === "question") {
          const ask = customTools.find((t) => t.name === "ask_owner");
          ok(ask);
          const { details } = await ask.execute(question, { text: "Which?" });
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

try {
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
    createBashToolDefinition: () => ({ name: "bash" }),
  }));
  // Static imports would bind the adapters before the SDK mocks are installed.
  const { createClaudeAdapter, readClaudeTranscript } = await import("../../../packages/agents/src/claude.ts");
  const { createPiAdapter, readPiTranscript } = await import("../../../packages/agents/src/pi.ts");
  for (const kind of ["claude", "pi"] as const) {
    try {
      const env = { CLAUDE_CONFIG_DIR: join(root, "claude") };
      const sessionDir = join(root, "pi");
      const create = () => (kind === "claude" ? createClaudeAdapter({ env }) : createPiAdapter({ sessionDir, agentDir: root }));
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
      mode = "question";
      const asking = create();
      deepStrictEqual((await run(asking, asking.start({ prompt: "ask" }, ws))).at(-1), {
        type: "question",
        questionId: question,
        text: "Which?",
      });
      const header = { type: "session", id: session, version: 3, timestamp: "2025-01-01T00:00:00Z", cwd: "/other-worker" };
      const pending = {
        type: "message",
        id: "abcd0001",
        parentId: null,
        message: { role: "toolResult", toolName: "ask_owner", details: { questionId: question }, content: [], isError: false },
      };
      const answered = { type: "message", id: "abcd0002", parentId: pending.id, message: { role: "user", content: answer } };
      const name = kind === "pi" ? `session_${session}.jsonl` : `${session}.jsonl`;
      const jsonl = (entries: object[]) => `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
      const original =
        kind === "pi"
          ? jsonl([header, pending])
          : jsonl([{ type: "assistant", sessionId: session, message: { content: [{ type: "tool_use", id: question }] } }]);
      const restored = kind === "pi" ? jsonl([{ ...header, cwd: root }, pending]) : original;
      const local =
        restored +
        jsonl([
          kind === "pi"
            ? answered
            : { type: "user", message: { content: [{ type: "tool_result", tool_use_id: question, content: answer }] } },
        ]);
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
        equal(calls[0]?.includes(answer), stage === "resume", "answer must be passed exactly once");
        if (stage === "resume") {
          const dir =
            kind === "pi"
              ? join(sessionDir, root.split("/").at(-1) ?? "")
              : join(env.CLAUDE_CONFIG_DIR, "projects", root.replaceAll(/[^a-zA-Z0-9]/gu, "-"));
          await Bun.write(join(dir, name), local);
        }
      }
      mode = "abort";
      const aborting = create();
      const aborted = await run(aborting, aborting.start({ prompt: "stop" }, ws));
      ok(aborted.at(-1)?.type === "result" && aborted.some((e) => e.type === "result" && e.outcome === "aborted"));
      await (kind === "pi" ? piStop.promise : signal.promise);
      console.log(`PASS ${kind} adapter`);
    } catch (error) {
      console.error(`FAIL ${kind} adapter`, error);
      process.exitCode = 1;
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
