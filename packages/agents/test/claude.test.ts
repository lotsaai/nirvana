import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import { createClaudeAdapter } from "../src/claude.ts";
import type { AgentEventEnvelope, AgentRun, ResumeHandle, SessionSpec } from "../src/types.ts";

const fixture = (name: string): Promise<SDKMessage[]> => Bun.file(join(import.meta.dir, "fixtures", `claude-${name}.json`)).json();

type QueryArgs = { prompt: AsyncIterable<SDKUserMessage>; options: Options };

interface Fake {
  queryFn: (args: QueryArgs) => AsyncIterable<SDKMessage>;
  calls: QueryArgs[];
  /** Hook invocations' results, in order. */
  hookResults: unknown[];
}

/** A fake query(): replays `messages`, optionally calling the PreToolUse hook when it sees a tool_use. */
function fakeQuery(messages: SDKMessage[], o: { hangAfter?: number; throwAfter?: { n: number; err: Error } } = {}): Fake {
  const fake: Fake = { calls: [], hookResults: [], queryFn: null as any };
  fake.queryFn = (args) => {
    fake.calls.push(args);
    const signal = args.options.abortController!.signal;
    return (async function* () {
      let i = 0;
      for (const m of messages) {
        if (signal.aborted) return;
        if (o.hangAfter !== undefined && i === o.hangAfter) {
          await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve())));
          throw new Error("aborted by signal");
        }
        if (o.throwAfter && i === o.throwAfter.n) throw o.throwAfter.err;
        // When the model "calls" AskUserQuestion, the CLI would fire the PreToolUse hook.
        const blocks: any[] = (m as any).type === "assistant" ? (m as any).message.content : [];
        for (const b of blocks) {
          if (b.type === "tool_use" && b.name === "AskUserQuestion") {
            const hook = args.options.hooks!.PreToolUse![0]!.hooks[0]!;
            fake.hookResults.push(
              await hook({ hook_event_name: "PreToolUse", tool_name: b.name, tool_input: b.input, tool_use_id: b.id } as any, b.id, { signal }),
            );
          }
        }
        i++;
        yield m;
      }
      if (o.hangAfter !== undefined && i === o.hangAfter) {
        await new Promise<void>((resolve) => (signal.aborted ? resolve() : signal.addEventListener("abort", () => resolve())));
      }
    })();
  };
  return fake;
}

async function collect(run: AgentRun): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of run.events) out.push(e);
  return out;
}

function expectWellFormed(events: AgentEventEnvelope[]) {
  expect(events.length).toBeGreaterThan(0);
  events.forEach((e, i) => {
    expect(e.seq).toBe(i + 1);
    expect(new Date(e.ts).toISOString()).toBe(e.ts);
  });
  expect(events.filter((e) => e.event.type === "settled").length).toBe(1);
  expect(events.at(-1)!.event.type).toBe("settled");
}

let dir: string;
let ws: Workspace;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "claude-test-"));
  ws = { driver: "worktree", taskId: "t1", path: dir, branch: "agent/t1", repoPath: dir, baseSha: "0".repeat(40) };
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const spec: SessionSpec = { taskId: "t1", prompt: "do the thing", appendSystemPrompt: "BE BRIEF", env: { FOO: "bar" } };
const adapterFor = (fake: Fake, extra = {}) => createClaudeAdapter({ queryFn: fake.queryFn, oauthToken: () => "tok-123", ...extra });

describe("claude adapter", () => {
  test("normal completion with a tool call and result", async () => {
    const fake = fakeQuery(await fixture("tool-completion"));
    const run = adapterFor(fake).start(spec, ws);
    const events = await collect(run);
    expectWellFormed(events);
    const types = events.map((e) => e.event.type);
    expect(types[0]).toBe("session_started");
    const call = events.find((e) => e.event.type === "tool_call")!.event as any;
    const res = events.find((e) => e.event.type === "tool_result")!.event as any;
    expect(call.name).toBe("Bash");
    expect(res.callId).toBe(call.callId);
    expect(res.isError).toBe(false);
    expect(res.output).toContain("direct_env_count=0");
    expect(types.indexOf("tool_call")).toBeLessThan(types.indexOf("tool_result"));
    expect(types.filter((t) => t === "usage").length).toBe(1);

    const r = await run.result();
    expect(r.status).toBe("completed");
    expect(r.agent).toBe("claude");
    expect(r.taskId).toBe("t1");
    expect(r.handle).toEqual({ agent: "claude", sessionId: "3a18ae41-5321-479c-8c1d-dc8bb54dc2a4", cwd: dir });
    expect(r.question).toBeUndefined();
    const usage = events.find((e) => e.event.type === "usage")!.event as any;
    expect(r.usage).toEqual({ inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, costUsd: usage.costUsd });
    expect(r.usage.outputTokens).toBeGreaterThan(0);
  });

  test("options passed to query: cwd, settingSources, preset prompt, env", async () => {
    const saved = { ...process.env };
    process.env.WORKER_SECRET = "s3cret";
    process.env.ANTHROPIC_API_KEY = "sk-nope";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "ambient-token";
    try {
      const fake = fakeQuery(await fixture("tool-completion"));
      const run = adapterFor(fake).start(spec, ws);
      await collect(run);
      expect(fake.calls.length).toBe(1);
      const o = fake.calls[0]!.options;
      expect(o.cwd).toBe(dir);
      expect(o.settingSources).toEqual(["user", "project"]);
      expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "BE BRIEF" });
      expect(o.resume).toBeUndefined();
      expect(o.permissionMode).toBe("bypassPermissions");
      expect(typeof o.canUseTool).toBe("function");
      expect(o.hooks!.PreToolUse![0]!.matcher).toBe("AskUserQuestion");
      // env = safeEnv(spec.env) + the injected token, nothing else (no WORKER_SECRET, no ambient token/API key)
      expect(o.env).toEqual({ ...safeEnv({ FOO: "bar" }), CLAUDE_CODE_OAUTH_TOKEN: "tok-123" });
      expect(o.env!.WORKER_SECRET).toBeUndefined();
      expect(o.env!.ANTHROPIC_API_KEY).toBeUndefined();
    } finally {
      for (const k of ["WORKER_SECRET", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
        if (k in saved) process.env[k] = saved[k]; else delete process.env[k];
      }
    }
  });

  test("no token => no CLAUDE_CODE_OAUTH_TOKEN in env; no append => preset without append", async () => {
    const fake = fakeQuery(await fixture("tool-completion"));
    const run = createClaudeAdapter({ queryFn: fake.queryFn, oauthToken: () => undefined }).start({ taskId: "t1", prompt: "x" }, ws);
    await collect(run);
    const o = fake.calls[0]!.options;
    expect(o.env).toEqual(safeEnv());
    expect(o.systemPrompt).toEqual({ type: "preset", preset: "claude_code" });
  });

  test("the first prompt is delivered as a user message on the input stream", async () => {
    let first: SDKUserMessage | undefined;
    const msgs = await fixture("tool-completion");
    const run = createClaudeAdapter({
      oauthToken: () => undefined,
      queryFn: (args) =>
        (async function* () {
          for await (const m of args.prompt) { first = m; break; }
          yield* msgs;
        })(),
    }).start(spec, ws);
    await collect(run);
    expect((first as any).message.content).toBe("do the thing");
  });

  test("deferred question => question event + waiting", async () => {
    const fake = fakeQuery(await fixture("deferred-question"));
    const run = adapterFor(fake).start(spec, ws);
    const events = await collect(run);
    expectWellFormed(events);
    const q = events.find((e) => e.event.type === "question")!.event as any;
    expect(q.questionId).toBe("toolu_01C3JCX9dBM49CL61ZdUH9EU");
    expect(q.text).toBe("Which color should I write to color.txt?");
    expect(q.options).toEqual(["Red", "Blue"]);
    const settled = events.at(-1)!.event as any;
    expect(settled.status).toBe("waiting");
    expect(events.at(-2)!.event.type).toBe("question");
    // the hook deferred
    expect(fake.hookResults).toEqual([{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer" } }]);

    const r = await run.result();
    expect(r.status).toBe("waiting");
    expect(r.question).toEqual({ questionId: q.questionId, text: q.text, options: ["Red", "Blue"] });
    expect(r.handle.sessionId).toBe("8b84d6f7-f25b-4adf-b87e-c9fccda92f48");
    expect(r.usage.costUsd).toBeGreaterThan(0);
  });

  test("answer resume => completed; hook allows with updatedInput.answers for the matching id", async () => {
    const deferred = await fixture("deferred-question");
    const tu = (deferred.find((m: any) => m.type === "result") as any).deferred_tool_use;
    // replay the original assistant tool_use (so the fake fires the hook), then the resumed messages
    const toolUseMsg = deferred.find((m: any) => m.type === "assistant")!;
    const fake = fakeQuery([toolUseMsg, ...(await fixture("answer-resume"))]);
    const handle: ResumeHandle = { agent: "claude", sessionId: "8b84d6f7-f25b-4adf-b87e-c9fccda92f48", cwd: dir };
    const run = adapterFor(fake).resume(handle, spec, ws, { answer: { questionId: tu.id, text: "Blue" } });
    const events = await collect(run);
    expectWellFormed(events);
    expect(fake.calls[0]!.options.resume).toBe(handle.sessionId);
    expect(fake.hookResults).toEqual([
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "allow",
          updatedInput: { ...tu.input, answers: { "Which color should I write to color.txt?": "Blue" } },
        },
      },
    ]);
    const r = await run.result();
    expect(r.status).toBe("completed");
    expect(r.summary).toContain("Blue");
    expect(r.question).toBeUndefined();
    expect(r.handle.sessionId).toBe(handle.sessionId);
  });

  test("a hook for a different tool_use id still defers when answering", async () => {
    const deferred = await fixture("deferred-question");
    const fake = fakeQuery(deferred);
    const handle: ResumeHandle = { agent: "claude", sessionId: "8b84d6f7-f25b-4adf-b87e-c9fccda92f48", cwd: dir };
    const run = adapterFor(fake).resume(handle, spec, ws, { answer: { questionId: "toolu_other", text: "Blue" } });
    await collect(run);
    expect((fake.hookResults[0] as any).hookSpecificOutput.permissionDecision).toBe("defer");
    expect((await run.result()).status).toBe("waiting");
  });

  test("resume with a prompt pushes it as the first user message", async () => {
    let first: any;
    const msgs = await fixture("answer-resume");
    const run = createClaudeAdapter({
      oauthToken: () => undefined,
      queryFn: (args) =>
        (async function* () {
          for await (const m of args.prompt) { first = m; break; }
          yield* msgs;
        })(),
    }).resume({ agent: "claude", sessionId: "s", cwd: dir }, spec, ws, { prompt: "keep going" });
    await collect(run);
    expect(first.message.content).toBe("keep going");
  });

  test("error result => failed with an error event", async () => {
    const base = await fixture("tool-completion");
    const bad = base.map((m: any) =>
      m.type === "result" ? { ...m, subtype: "error_max_turns", is_error: true, errors: ["hit max turns"] } : m,
    ) as SDKMessage[];
    const run = adapterFor(fakeQuery(bad)).start(spec, ws);
    const events = await collect(run);
    expectWellFormed(events);
    const err = events.find((e) => e.event.type === "error")!.event as any;
    expect(err.message).toBe("hit max turns");
    expect(events.at(-2)!.event.type).toBe("error");
    const r = await run.result();
    expect(r.status).toBe("failed");
    expect(r.summary).toBe("hit max turns");
  });

  test("thrown SDK error => failed, result() does not reject", async () => {
    const base = await fixture("tool-completion");
    const run = adapterFor(fakeQuery(base, { throwAfter: { n: 2, err: new Error("boom") } })).start(spec, ws);
    const events = await collect(run);
    expectWellFormed(events);
    expect(events.some((e) => e.event.type === "error" && (e.event as any).message === "boom")).toBe(true);
    const r = await run.result();
    expect(r.status).toBe("failed");
    expect(r.summary).toBe("boom");
  });

  test("stream ending without a result => failed", async () => {
    const base = (await fixture("tool-completion")).filter((m) => m.type !== "result");
    const run = adapterFor(fakeQuery(base)).start(spec, ws);
    const events = await collect(run);
    expectWellFormed(events);
    expect((await run.result()).status).toBe("failed");
  });

  test("abort mid-run => aborted; abort twice is safe with one settled", async () => {
    const base = await fixture("tool-completion");
    const fake = fakeQuery(base, { hangAfter: 2 });
    const run = adapterFor(fake).start(spec, ws);
    const seen: AgentEventEnvelope[] = [];
    const consumer = (async () => {
      for await (const e of run.events) seen.push(e);
    })();
    // wait until the tool_call has been seen
    for (let i = 0; i < 200 && !seen.some((e) => e.event.type === "tool_call"); i++) await Bun.sleep(5);
    expect(seen.some((e) => e.event.type === "tool_call")).toBe(true);
    await Promise.all([run.abort(), run.abort()]);
    await run.abort();
    await consumer;
    expectWellFormed(seen);
    expect((seen.at(-1)!.event as any).status).toBe("aborted");
    expect(fake.calls[0]!.options.abortController!.signal.aborted).toBe(true);
    const r = await run.result();
    expect(r.status).toBe("aborted");
    // usage/handle survive
    expect(r.handle.sessionId).toBe("3a18ae41-5321-479c-8c1d-dc8bb54dc2a4");
    // nothing is emitted after the abort even if the SDK stream keeps going
    await Bun.sleep(20);
    expect(seen.filter((e) => e.event.type === "settled").length).toBe(1);
  });

  test("abort before anything arrives => aborted", async () => {
    const fake = fakeQuery(await fixture("tool-completion"), { hangAfter: 0 });
    const run = adapterFor(fake).start(spec, ws);
    await run.abort();
    const events = await collect(run);
    expectWellFormed(events);
    expect((await run.result()).status).toBe("aborted");
  });

  test("resume with a mismatched cwd fails fast without calling query", async () => {
    const fake = fakeQuery(await fixture("answer-resume"));
    const run = adapterFor(fake).resume({ agent: "claude", sessionId: "s1", cwd: "/somewhere/else" }, spec, ws);
    const events = await collect(run);
    expectWellFormed(events);
    expect(fake.calls.length).toBe(0);
    const err = events.find((e) => e.event.type === "error")!.event as any;
    expect(err.message).toContain("does not match workspace");
    const r = await run.result();
    expect(r.status).toBe("failed");
    expect(r.handle.sessionId).toBe("s1");
  });

  test("resume with a non-claude handle fails fast", async () => {
    const fake = fakeQuery([]);
    const run = adapterFor(fake).resume({ agent: "pi", sessionId: "x" }, spec, ws);
    expect((await run.result()).status).toBe("failed");
    expect(fake.calls.length).toBe(0);
  });

  test("steer after settle rejects; steer while running is accepted", async () => {
    const base = await fixture("tool-completion");
    const fake = fakeQuery(base, { hangAfter: 2 });
    const run = adapterFor(fake).start(spec, ws);
    await Bun.sleep(20);
    await run.steer("go left");
    await run.abort();
    await expect(run.steer("too late")).rejects.toThrow(/settled/);
    await collect(run);

    const done = adapterFor(fakeQuery(base)).start(spec, ws);
    await done.result();
    await expect(done.steer("nope")).rejects.toThrow();
  });
});
