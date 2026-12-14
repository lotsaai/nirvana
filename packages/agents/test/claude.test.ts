import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Options, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { safeEnv, type Workspace } from "@nirvana/workspace";
import { createClaudeAdapter, mapClaudeMessages } from "../src/claude.ts";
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

  test("spec.env reaches the CLI process (the daemon puts its per-session marker there, and the CLI's Bash tool inherits it)", async () => {
    const fake = fakeQuery(await fixture("tool-completion"));
    const run = createClaudeAdapter({ queryFn: fake.queryFn, oauthToken: () => undefined }).start(
      { taskId: "t1", prompt: "x", env: { NIRVANA_SESSION_ID: "session-abc" } },
      ws,
    );
    await collect(run);
    expect(fake.calls[0]!.options.env!.NIRVANA_SESSION_ID).toBe("session-abc");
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

  test("answer resume => the fake calls the hook itself and its result depends on the returned updatedInput", async () => {
    const deferred = await fixture("deferred-question");
    const tu = (deferred.find((m: any) => m.type === "result") as any).deferred_tool_use;
    const resumed = await fixture("answer-resume");
    const hookResults: any[] = [];
    let first: any = "unset";
    let optionsResume: unknown;
    const NO_PROMPT = Symbol("no-prompt");
    const queryFn = (args: QueryArgs) =>
      (async function* () {
        // The real CLI re-runs the deferred call and fires the hook with the same tool_use id.
        const hook = args.options.hooks!.PreToolUse![0]!.hooks[0]!;
        const out: any = await hook({ hook_event_name: "PreToolUse", tool_name: tu.name, tool_input: tu.input, tool_use_id: tu.id } as any, tu.id, { signal: args.options.abortController!.signal });
        hookResults.push(out);
        const given = out?.hookSpecificOutput?.updatedInput?.answers?.[tu.input.questions[0].question];
        const it = args.prompt[Symbol.asyncIterator]();
        // Race the raw next(): a queued prompt makes it resolve first (it comes first in the race); the sentinel only
        // wins if the queue is empty. (Wrapping next() in .then() added a hop and made the sentinel always win.)
        first = await Promise.race([it.next(), Promise.resolve(NO_PROMPT)]);
        optionsResume = args.options.resume;
        for (const m of resumed as any[]) {
          // the tool result the model sees is built from the hook's answer, so a wrong/missing answer changes it
          yield m.type === "result" ? { ...m, result: `The owner chose ${given}` } : m;
        }
      })();
    const handle: ResumeHandle = { agent: "claude", sessionId: "8b84d6f7-f25b-4adf-b87e-c9fccda92f48", cwd: dir };
    const run = createClaudeAdapter({ queryFn, oauthToken: () => "tok-123" }).resume(handle, spec, ws, { answer: { questionId: tu.id, text: "Blue" } });
    const events = await collect(run);
    expectWellFormed(events);
    expect(first).toBe(NO_PROMPT); // an answer resume sends no new prompt; the deferred call is the input
    expect(optionsResume).toBe(handle.sessionId);
    expect(hookResults).toEqual([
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
    expect(r.summary).toBe("The owner chose Blue");
    expect(r.question).toBeUndefined();
    expect(r.handle.sessionId).toBe(handle.sessionId);
  });

  test("a two-question AskUserQuestion is denied with a one-at-a-time reason, never deferred", async () => {
    const deferred = await fixture("deferred-question");
    const tu = (deferred.find((m: any) => m.type === "result") as any).deferred_tool_use;
    const two = { questions: [...tu.input.questions, { ...tu.input.questions[0], question: "And which shape?" }] };
    const hook = (answer?: { questionId: string; text: string }) => {
      let h: any;
      const adapter = createClaudeAdapter({
        oauthToken: () => undefined,
        queryFn: (args) => ((h = args.options.hooks!.PreToolUse![0]!.hooks[0]!), (async function* () {})()),
      });
      const run = answer
        ? adapter.resume({ agent: "claude", sessionId: "s", cwd: dir }, spec, ws, { answer })
        : adapter.start(spec, ws);
      return run.result().then(() => h({ hook_event_name: "PreToolUse", tool_name: "AskUserQuestion", tool_input: two, tool_use_id: tu.id }, tu.id, { signal: new AbortController().signal }));
    };
    for (const out of [await hook(), await hook({ questionId: tu.id, text: "Blue" })]) {
      const o = out.hookSpecificOutput;
      expect(o.permissionDecision).toBe("deny");
      expect(o.permissionDecisionReason).toMatch(/one question at a time/);
    }
  });

  test("canUseTool is supplied (it makes AskUserQuestion available) and only ever allows", async () => {
    const fake = fakeQuery(await fixture("tool-completion"));
    await collect(adapterFor(fake).start(spec, ws));
    const can = fake.calls[0]!.options.canUseTool!;
    expect(await can("AskUserQuestion", { a: 1 }, {} as any)).toEqual({ behavior: "allow", updatedInput: { a: 1 } });
  });

  test("cost on resume is this run's spend, not the session's cumulative total", async () => {
    const deferred = await fixture("deferred-question");
    const resumed = await fixture("answer-resume");
    const waitingCost = (deferred.find((m: any) => m.type === "result") as any).total_cost_usd;
    const resumeResult: any = resumed.find((m: any) => m.type === "result");
    // real recording: the resumed result's total includes the waiting run's cost
    expect(resumeResult.total_cost_usd).toBeCloseTo(waitingCost + resumeResult.model_usage_since_last_result["claude-haiku-5-5"].costUSD, 10);
    const evs = mapClaudeMessages(resumed, "/x");
    const usage = evs.find((e) => e.type === "usage") as any;
    expect(usage.costUsd).toBeCloseTo(0.00050189, 8);
    expect(usage.costUsd).toBeLessThan(waitingCost);
  });

  test("cost over two results without per-result data is differenced from the cumulative total", () => {
    const res = (total: number) => ({ type: "result", subtype: "success", is_error: false, session_id: "s", result: "r", total_cost_usd: total, usage: { input_tokens: 1, output_tokens: 1 } }) as any as SDKMessage;
    const evs = mapClaudeMessages([res(0.1), res(0.25)], "/x");
    const costs = evs.filter((e) => e.type === "usage").map((e: any) => e.costUsd);
    expect(costs[0]).toBeCloseTo(0.1, 10);
    expect(costs[1]).toBeCloseTo(0.15, 10);
  });

  test("resumed run: a result without per-result cost data reports no costUsd; a fresh run keeps the total", async () => {
    const noPerResult = (total: number) =>
      [{ type: "system", subtype: "init", session_id: "s", model: "m" }, { type: "result", subtype: "success", is_error: false, session_id: "s", result: "r", total_cost_usd: total, usage: { input_tokens: 1, output_tokens: 1 } }] as any as SDKMessage[];
    const usageOf = async (resumeRun: boolean) => {
      const a = createClaudeAdapter({ oauthToken: () => undefined, queryFn: () => (async function* () { yield* noPerResult(5); })() });
      const run = resumeRun ? a.resume({ agent: "claude", sessionId: "s", cwd: dir }, spec, ws, { prompt: "go" }) : a.start(spec, ws);
      const evs = await collect(run);
      return { ev: evs.map((e) => e.event).find((e) => e.type === "usage") as any, result: await run.result() };
    };
    const resumed = await usageOf(true);
    expect("costUsd" in resumed.ev).toBe(false);
    expect(resumed.result.usage.costUsd).toBeUndefined();
    const fresh = await usageOf(false);
    expect(fresh.ev.costUsd).toBe(5);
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

  test("a steer() made synchronously after start() arrives after the task prompt", async () => {
    const got: string[] = [];
    const msgs = await fixture("tool-completion");
    const run = createClaudeAdapter({
      oauthToken: () => undefined,
      queryFn: (args) =>
        (async function* () {
          const it = args.prompt[Symbol.asyncIterator]();
          for (let i = 0; i < 2; i++) got.push(((await it.next()).value as any).message.content);
          yield* msgs;
        })(),
    }).start(spec, ws);
    const steered = run.steer("go left"); // same tick as start()
    await steered;
    await collect(run);
    expect(got).toEqual(["do the thing", "go left"]);
  });

  test("abort() before the deferred launch ran never calls queryFn", async () => {
    for (const mode of ["start", "answer-resume", "prompt-resume"] as const) {
      const fake = fakeQuery(await fixture("tool-completion"));
      const a = adapterFor(fake);
      const h: ResumeHandle = { agent: "claude", sessionId: "s", cwd: dir };
      const run = mode === "start" ? a.start(spec, ws) : a.resume(h, spec, ws, mode === "answer-resume" ? { answer: { questionId: "q", text: "x" } } : { prompt: "p" });
      await run.abort(); // synchronously after launch, before the microtask that would call queryFn
      await new Promise((r) => setImmediate(r)); // let any scheduled launch run
      expect(fake.calls.length).toBe(0);
      expect((await run.result()).status).toBe("aborted");
      expectWellFormed(await collect(run));
    }
  });

  test("steer after settle rejects; a steer while running reaches the input stream", async () => {
    const base = await fixture("tool-completion");
    const got: string[] = [];
    let gotSteer!: () => void;
    const steerSeen = new Promise<void>((r) => (gotSteer = r));
    const run = createClaudeAdapter({
      oauthToken: () => undefined,
      queryFn: (args) =>
        (async function* () {
          const it = args.prompt[Symbol.asyncIterator]();
          got.push(((await it.next()).value as any).message.content);
          yield base[0]!; // the run is now underway
          got.push(((await it.next()).value as any).message.content);
          gotSteer();
          await new Promise<void>((resolve) => args.options.abortController!.signal.addEventListener("abort", () => resolve()));
        })(),
    }).start(spec, ws);
    const consumer = collect(run);
    await new Promise((r) => setImmediate(r)); // let the first message be consumed (no timing assumptions below)
    await run.steer("go left");
    await steerSeen;
    expect(got).toEqual(["do the thing", "go left"]);
    await run.abort();
    await expect(run.steer("too late")).rejects.toThrow(/settled/);
    await consumer;

    const done = adapterFor(fakeQuery(base)).start(spec, ws);
    await done.result();
    await expect(done.steer("nope")).rejects.toThrow();
  });
});
