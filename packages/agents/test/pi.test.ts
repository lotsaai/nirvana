import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Workspace } from "@nirvana/workspace";
import { PiAdapter } from "../src/pi.ts";
import type { AgentEvent, AgentEventEnvelope, AgentRun, ResultEnvelope, ResumeHandle, SessionSpec } from "../src/types.ts";
import { eventOf, lastEvent, must } from "./helpers.ts";

// pi-ai is not a direct dependency of this package; resolve it relative to pi-coding-agent, which is.
const piCodingAgent = Bun.resolveSync("@earendil-works/pi-coding-agent", import.meta.dir);
// Its types are not resolvable from here either, so this describes the part of its faux provider these tests use.
type ProviderConfig = Parameters<ModelRuntime["registerProvider"]>[1];
type PiModel = NonNullable<ConstructorParameters<typeof PiAdapter>[0]>["model"];
interface FauxBlock {
  readonly type: string;
}
interface FauxMessage {
  readonly role: string;
}
type FauxStep = FauxMessage | ((ctx: { messages: FauxMessage[] }) => FauxMessage);
interface FauxCore {
  api: string;
  streamSimple: ProviderConfig["streamSimple"];
  models: { id: string; name?: string; cost: NonNullable<ProviderConfig["models"]>[number]["cost"] }[];
  setResponses(steps: FauxStep[]): void;
}
interface PiAiFaux {
  createFauxCore(options: { provider: string; models: { id: string }[] }): FauxCore;
  fauxAssistantMessage(content: string | FauxBlock[], options?: { stopReason?: "error"; errorMessage?: string }): FauxMessage;
  fauxToolCall(name: string, args: { [k: string]: string | string[] }, options?: { id?: string }): FauxBlock;
}
const piAi: PiAiFaux = await import(Bun.resolveSync("@earendil-works/pi-ai", dirname(piCodingAgent)));
const { createFauxCore, fauxAssistantMessage, fauxToolCall } = piAi;

interface Env {
  root: string;
  ws: Workspace;
  core: FauxCore;
  rt: ModelRuntime;
  adapter: PiAdapter;
  newAdapter(): PiAdapter;
}

const roots: string[] = [];
const savedToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;

async function setup(): Promise<Env> {
  const root = mkdtempSync(join(tmpdir(), "pi-adapter-test-"));
  roots.push(root);
  const wsPath = join(root, "work");
  Bun.spawnSync(["mkdir", "-p", wsPath]);
  const ws: Workspace = {
    driver: "worktree",
    taskId: "t1",
    path: wsPath,
    branch: "agent/t1",
    repoPath: root,
    baseSha: "0".repeat(40),
  };
  const core = createFauxCore({ provider: "faux", models: [{ id: "m1" }] });
  const rt = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(root, "models-store.json"),
    refreshOnCreate: false,
  });
  rt.registerProvider("faux", {
    api: core.api,
    apiKey: "x",
    baseUrl: "http://faux.invalid",
    streamSimple: core.streamSimple,
    models: core.models.map((m) => ({
      id: m.id,
      name: m.name ?? m.id,
      reasoning: false,
      input: ["text"],
      contextWindow: 100000,
      maxTokens: 4096,
      cost: m.cost,
    })),
  });
  const model = rt.getPhysicalModel("faux", "m1");
  if (!model) throw new Error("faux model not registered");
  const agentDir = join(root, "agent");
  const newAdapter = () => new PiAdapter({ sessionDir: join(root, "sessions"), agentDir, modelRuntime: rt, model: model as PiModel });
  return { root, ws, core, rt, adapter: newAdapter(), newAdapter };
}

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({ taskId: "t1", prompt: "do the thing", ...over });

async function collect(run: AgentRun, onEvent?: (e: AgentEventEnvelope) => void): Promise<AgentEventEnvelope[]> {
  const out: AgentEventEnvelope[] = [];
  for await (const e of run.events) {
    out.push(e);
    onEvent?.(e);
  }
  return out;
}

const types = (evs: AgentEventEnvelope[]) => evs.map((e) => e.event.type);
const ofType = <T extends AgentEvent["type"]>(evs: AgentEventEnvelope[], t: T) =>
  evs.map((e) => e.event).filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);

/** Contract checks that apply to every run. */
function expectWellFormed(evs: AgentEventEnvelope[], result: ResultEnvelope) {
  expect(evs.length).toBeGreaterThan(0);
  evs.forEach((e) => {
    expect(e.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(new Date(e.ts).toISOString()).toBe(e.ts);
  });
  expect(new Set(evs.map((e) => e.id)).size).toBe(evs.length);
  expect(evs.filter((e) => e.event.type === "settled")).toHaveLength(1);
  expect(lastEvent(evs).type).toBe("settled");
  expect(eventOf(evs, "settled").status).toBe(result.status);
}

beforeEach(() => {
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "SECRETPROBE";
});

afterEach(() => {
  if (savedToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
  while (roots.length) rmSync(must(roots.pop(), "a temp root"), { recursive: true, force: true });
});

describe("PiAdapter (faux model)", () => {
  test("normal completion", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("all done")]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const result = await run.result();

    expectWellFormed(evs, result);
    expect(types(evs)[0]).toBe("session_started");
    expect(ofType(evs, "assistant_text").map((e) => e.text)).toEqual(["all done"]);
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("all done");
    expect(result.agent).toBe("pi");
    expect(result.taskId).toBe("t1");
    expect(result.handle.agent).toBe("pi");
    expect(typeof result.handle.sessionId).toBe("string");
    const file = result.handle.sessionFile as string;
    expect(existsSync(file)).toBe(true);
    expect(file.startsWith(join(t.root, "sessions"))).toBe(true);
    // usage is summed from the faux model's usage reports
    const usage = ofType(evs, "usage");
    expect(usage.length).toBe(1);
    expect(result.usage.outputTokens).toBe(must(usage[0], "a usage event").outputTokens);
    expect(result.usage.outputTokens).toBeGreaterThan(0);
    expect(result.usage.inputTokens).toBe(must(usage[0], "a usage event").inputTokens);
  });

  test("tool call and result; usage summed across turns", async () => {
    const t = await setup();
    t.core.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "echo hello > out.txt && cat out.txt" })]),
      fauxAssistantMessage("wrote it"),
    ]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const result = await run.result();

    expectWellFormed(evs, result);
    const calls = ofType(evs, "tool_call");
    const results = ofType(evs, "tool_result");
    expect(calls).toHaveLength(1);
    const call = must(calls[0], "a tool_call");
    const res = must(results[0], "a tool_result");
    expect(call.name).toBe("bash");
    expect(call.input).toMatchObject({ command: expect.stringContaining("echo hello") });
    expect(results).toHaveLength(1);
    expect(res.callId).toBe(call.callId);
    expect(res.isError).toBe(false);
    expect(res.output).toContain("hello");
    expect(readFileSync(join(t.ws.path, "out.txt"), "utf8")).toBe("hello\n");
    expect(types(evs).indexOf("tool_call")).toBeLessThan(types(evs).indexOf("tool_result"));

    const usage = ofType(evs, "usage");
    expect(usage).toHaveLength(2);
    expect(result.usage.outputTokens).toBe(usage.reduce((a, u) => a + u.outputTokens, 0));
    expect(result.usage.inputTokens).toBe(usage.reduce((a, u) => a + u.inputTokens, 0));
    expect(result.status).toBe("completed");
  });

  test("bash tool commands do not see the worker's secrets", async () => {
    const t = await setup();
    expect(process.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("SECRETPROBE");
    t.core.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: `echo "T=\${CLAUDE_CODE_OAUTH_TOKEN:-unset} X=\${NIRVANA_EXTRA:-unset}"; env` }),
      ]),
      fauxAssistantMessage("checked"),
    ]);
    const run = t.adapter.start(spec({ env: { NIRVANA_EXTRA: "from-spec" } }), t.ws);
    const evs = await collect(run);
    const result = await run.result();

    expect(result.status).toBe("completed");
    const out = must(ofType(evs, "tool_result")[0], "a tool_result").output;
    expect(out).toContain("T=unset");
    expect(out).toContain("X=from-spec"); // spec.env does reach the command
    expect(out).not.toContain("SECRETPROBE");
    expect(out).toContain("PI_SESSION_ID="); // Pi's own session vars are still exposed
    // and nowhere in the event stream
    expect(JSON.stringify(evs)).not.toContain("SECRETPROBE");
  });

  test("model failure settles failed with an error event", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider exploded" })]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const result = await run.result();

    expectWellFormed(evs, result);
    expect(result.status).toBe("failed");
    expect(result.summary).toContain("provider exploded");
    expect(ofType(evs, "error").some((e) => e.message.includes("provider exploded"))).toBe(true);
    expect(types(evs).indexOf("error")).toBeLessThan(types(evs).indexOf("settled"));
  });

  test("setup failure (unknown model) settles failed; result() never rejects", async () => {
    const t = await setup();
    const adapter = new PiAdapter({ sessionDir: join(t.root, "sessions"), agentDir: join(t.root, "agent"), modelRuntime: t.rt });
    const run = adapter.start(spec({ model: "nope/missing" }), t.ws);
    const evs = await collect(run);
    const result = await run.result();
    expectWellFormed(evs, result);
    expect(result.status).toBe("failed");
    expect(must(ofType(evs, "error")[0], "an error event").message).toContain("nope/missing");
  });

  test("spec.model selects a registered model", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("ok")]);
    const adapter = new PiAdapter({ sessionDir: join(t.root, "sessions"), agentDir: join(t.root, "agent"), modelRuntime: t.rt });
    const run = adapter.start(spec({ model: "faux/m1" }), t.ws);
    const evs = await collect(run);
    expect((await run.result()).status).toBe("completed");
    expect(eventOf(evs, "session_started").model).toBe("faux/m1");
  });

  test("abort mid-run settles aborted; abort is idempotent; steer rejects after settle", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })]), fauxAssistantMessage("never reached")]);
    const run = t.adapter.start(spec(), t.ws);
    const started = Date.now();
    let toolStarted!: () => void;
    const toolSeen = new Promise<void>((r) => (toolStarted = r));
    const evsP = collect(run, (e) => e.event.type === "tool_call" && toolStarted());
    await toolSeen;
    await new Promise((r) => setTimeout(r, 300)); // let the sleep actually start
    await Promise.all([run.abort(), run.abort()]);
    await run.abort();
    const evs = await evsP;
    const result = await run.result();

    expect(Date.now() - started).toBeLessThan(15000);
    expectWellFormed(evs, result);
    expect(result.status).toBe("aborted");
    expect(types(evs).filter((x) => x === "settled")).toHaveLength(1);
    await expect(run.steer("too late")).rejects.toThrow();
    await run.abort(); // still fine after settle
    expect((await run.result()).status).toBe("aborted");
  });

  test("abort before the session is ready still settles aborted", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("x")]);
    const run = t.adapter.start(spec(), t.ws);
    await run.abort();
    const result = await run.result();
    expect(result.status).toBe("aborted");
    expectWellFormed(await collect(run), result);
  });

  test("steer reaches a running session", async () => {
    const t = await setup();
    const seen: string[] = [];
    t.core.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 1" })]),
      (ctx) => {
        seen.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage("steered");
      },
    ]);
    const run = t.adapter.start(spec(), t.ws);
    const evsP = collect(run);
    await new Promise((r) => setTimeout(r, 500));
    await run.steer("use tabs please");
    const evs = await evsP;
    const result = await run.result();
    expectWellFormed(evs, result);
    expect(result.status).toBe("completed");
    expect(seen.join("")).toContain("use tabs please");
  });

  test("ask_owner settles waiting; resume with the answer completes", async () => {
    const t = await setup();
    t.core.setResponses([
      fauxAssistantMessage([fauxToolCall("ask_owner", { text: "Which db?", options: ["pg", "sqlite"] }, { id: "q-1" })]),
    ]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const waiting = await run.result();

    expectWellFormed(evs, waiting);
    expect(waiting.status).toBe("waiting");
    expect(waiting.question).toEqual({ questionId: "q-1", text: "Which db?", options: ["pg", "sqlite"] });
    expect(ofType(evs, "question")).toEqual([{ type: "question", questionId: "q-1", text: "Which db?", options: ["pg", "sqlite"] }]);

    // a wrong questionId is refused
    const bad = t.newAdapter().resume(waiting.handle, spec(), t.ws, { answer: { questionId: "nope", text: "pg" } });
    const badResult = await bad.result();
    expect(badResult.status).toBe("failed");
    expect(badResult.summary).toContain("q-1");
    await collect(bad);

    // the right one continues
    let sawAnswer = "";
    t.core.setResponses([
      (ctx) => {
        sawAnswer = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("using pg");
      },
    ]);
    const run2 = t.newAdapter().resume(waiting.handle, spec(), t.ws, { answer: { questionId: "q-1", text: "pg please" } });
    const evs2 = await collect(run2);
    const done = await run2.result();
    expectWellFormed(evs2, done);
    expect(done.status).toBe("completed");
    expect(done.summary).toBe("using pg");
    expect(done.handle.sessionFile).toBe(waiting.handle.sessionFile);
    expect(sawAnswer).toContain("pg please");
    expect(sawAnswer).toContain("Which db?");
    // the answer cannot be replayed once consumed
    const again = t.newAdapter().resume(done.handle, spec(), t.ws, { answer: { questionId: "q-1", text: "pg please" } });
    expect((await again.result()).status).toBe("failed");
    await collect(again);
  });

  test("ask_owner sharing a batch with another tool still settles waiting (not aborted)", async () => {
    const t = await setup();
    t.core.setResponses([
      fauxAssistantMessage([
        fauxToolCall("bash", { command: "echo side-effect > side.txt" }),
        fauxToolCall("ask_owner", { text: "Proceed?" }, { id: "q-2" }),
      ]),
      fauxAssistantMessage("should not run before the owner answers"),
    ]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const result = await run.result();
    expectWellFormed(evs, result);
    expect(result.status).toBe("waiting");
    expect(result.question?.questionId).toBe("q-2");
    expect(ofType(evs, "tool_result")).toHaveLength(2);
    expect(ofType(evs, "assistant_text").map((e) => e.text)).not.toContain("should not run before the owner answers");

    // the session is still resumable with the answer
    t.core.setResponses([fauxAssistantMessage("go on")]);
    const run2 = t.newAdapter().resume(result.handle, spec(), t.ws, { answer: { questionId: "q-2", text: "yes" } });
    await collect(run2);
    expect((await run2.result()).status).toBe("completed");
  });

  test("resume after the run object is discarded continues the same session file", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("first part")]);
    let run: AgentRun | undefined = t.adapter.start(spec(), t.ws);
    await collect(run);
    const first = await run.result();
    run = undefined; // discard the run and the adapter
    const handle = JSON.parse(JSON.stringify(first.handle)); // handles are plain JSON

    let seen = "";
    t.core.setResponses([
      (ctx) => {
        seen = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("second part");
      },
    ]);
    const before = readFileSync(handle.sessionFile, "utf8").split("\n").filter(Boolean).length;
    const run2 = t.newAdapter().resume(handle, spec(), t.ws, { prompt: "now do the second part" });
    const evs = await collect(run2);
    const second = await run2.result();

    expectWellFormed(evs, second);
    expect(second.status).toBe("completed");
    expect(second.summary).toBe("second part");
    expect(second.handle.sessionId).toBe(handle.sessionId);
    expect(second.handle.sessionFile).toBe(handle.sessionFile);
    expect(seen).toContain("do the thing"); // the original prompt is in the replayed history
    expect(seen).toContain("first part");
    expect(seen).toContain("now do the second part");
    const after = readFileSync(handle.sessionFile, "utf8").split("\n").filter(Boolean).length;
    expect(after).toBeGreaterThan(before);
  });

  test("resume without input after an interruption sends a continue prompt", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("part one")]);
    const first = await (async () => {
      const r = t.adapter.start(spec(), t.ws);
      await collect(r);
      return r.result();
    })();
    let seen = "";
    t.core.setResponses([
      (ctx) => {
        seen = JSON.stringify(ctx.messages);
        return fauxAssistantMessage("resumed");
      },
    ]);
    const r2 = t.newAdapter().resume(first.handle, spec(), t.ws);
    await collect(r2);
    expect((await r2.result()).status).toBe("completed");
    expect(seen).toContain("interrupted");
  });

  test("resume with a missing session file settles failed", async () => {
    const t = await setup();
    const r = t.adapter.resume({ agent: "pi", sessionId: "x", sessionFile: join(t.root, "gone.jsonl") }, spec(), t.ws);
    const evs = await collect(r);
    const result = await r.result();
    expectWellFormed(evs, result);
    expect(result.status).toBe("failed");
  });
  test("machine setup: extensions in agentDir load by default and can be turned off", async () => {
    const mk = async (loadExtensions?: boolean) => {
      const t = await setup();
      mkdirSync(join(t.root, "agent", "extensions"), { recursive: true });
      writeFileSync(
        join(t.root, "agent", "extensions", "probe.ts"),
        `export default function (pi: any) {
  pi.registerTool({ name: "ext_probe", label: "probe", description: "probe", parameters: { type: "object", properties: {} },
    async execute() { return { content: [{ type: "text", text: "EXT-LOADED" }], details: {} }; } });
}\n`,
      );
      t.core.setResponses([fauxAssistantMessage([fauxToolCall("ext_probe", {})]), fauxAssistantMessage("ok")]);
      const adapter = new PiAdapter({
        sessionDir: join(t.root, "sessions"),
        agentDir: join(t.root, "agent"),
        modelRuntime: t.rt,
        model: t.rt.getPhysicalModel("faux", "m1") as PiModel,
        ...(loadExtensions === undefined ? {} : { loadExtensions }),
      });
      const run = adapter.start(spec(), t.ws);
      return must(ofType(await collect(run), "tool_result")[0], "a tool_result");
    };
    const dflt = await mk();
    expect(dflt.isError).toBe(false);
    expect(dflt.output).toBe("EXT-LOADED");
    const off = await mk(false);
    expect(off.isError).toBe(true);
    expect(off.output).not.toContain("EXT-LOADED");
  });

  const writeExt = (root: string, body: string) => {
    mkdirSync(join(root, "agent", "extensions"), { recursive: true });
    writeFileSync(join(root, "agent", "extensions", "life.ts"), body);
  };
  const lifecycleExt = (startBody: string) => `export default function (pi: any) {
  let ready = false;
  pi.on("session_start", async () => { ${startBody} ready = true; });
  pi.registerTool({ name: "needs_start", label: "n", description: "n", parameters: { type: "object", properties: {} },
    async execute() { if (!ready) throw new Error("NOT-STARTED"); return { content: [{ type: "text", text: "STARTED" }], details: {} }; } });
}\n`;

  test("extension lifecycle: session_start runs before the prompt on start and on resume", async () => {
    const t = await setup();
    writeExt(t.root, lifecycleExt(""));
    const adapter = new PiAdapter({
      sessionDir: join(t.root, "sessions"),
      agentDir: join(t.root, "agent"),
      modelRuntime: t.rt,
      model: t.rt.getPhysicalModel("faux", "m1") as PiModel,
    });
    t.core.setResponses([fauxAssistantMessage([fauxToolCall("needs_start", {})]), fauxAssistantMessage("ok")]);
    const run = adapter.start(spec(), t.ws);
    const out = must(ofType(await collect(run), "tool_result")[0], "a tool_result");
    expect(out.output).toBe("STARTED");
    const first = await run.result();
    expect(first.status).toBe("completed");

    t.core.setResponses([fauxAssistantMessage([fauxToolCall("needs_start", {})]), fauxAssistantMessage("ok2")]);
    const run2 = adapter.resume(first.handle, spec(), t.ws, { prompt: "again" });
    expect(must(ofType(await collect(run2), "tool_result")[0], "a tool_result").output).toBe("STARTED");
  });

  test("extension lifecycle: a throwing session_start handler fails the run with its message", async () => {
    const t = await setup();
    writeExt(t.root, lifecycleExt(`throw new Error("EXT-BOOM");`));
    const adapter = new PiAdapter({
      sessionDir: join(t.root, "sessions"),
      agentDir: join(t.root, "agent"),
      modelRuntime: t.rt,
      model: t.rt.getPhysicalModel("faux", "m1") as PiModel,
    });
    t.core.setResponses([fauxAssistantMessage("should not run")]);
    const run = adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const r = await run.result();
    expect(r.status).toBe("failed");
    expect(r.summary).toContain("EXT-BOOM");
    expect(ofType(evs, "assistant_text")).toEqual([]);
  });

  test("extension that fails to load fails the run", async () => {
    const t = await setup();
    writeExt(t.root, `export default function (pi: any) { throw new Error("LOAD-BOOM"); }\n`);
    const adapter = new PiAdapter({
      sessionDir: join(t.root, "sessions"),
      agentDir: join(t.root, "agent"),
      modelRuntime: t.rt,
      model: t.rt.getPhysicalModel("faux", "m1") as PiModel,
    });
    const run = adapter.start(spec(), t.ws);
    await collect(run);
    const r = await run.result();
    expect(r.status).toBe("failed");
    expect(r.summary).toContain("LOAD-BOOM");
  });

  test("question is published only after ask_owner's result is persisted", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage([fauxToolCall("ask_owner", { text: "Which db?" }, { id: "q-9" })])]);
    const run = t.adapter.start(spec(), t.ws);
    let fileAtQuestion = "";
    let sessionFile = "";
    const evs = await collect(run, (e) => {
      if (e.event.type === "session_started") sessionFile = String(e.event.handle.sessionFile);
      if (e.event.type === "question") fileAtQuestion = readFileSync(sessionFile, "utf8");
    });
    expect((await run.result()).status).toBe("waiting");
    expect(ofType(evs, "question").length).toBe(1);
    const persisted = fileAtQuestion
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(
      persisted.some(
        (en) => en.message?.role === "toolResult" && en.message.toolName === "ask_owner" && en.message.details?.questionId === "q-9",
      ),
    ).toBe(true);
  });

  test("machine setup: agentDir settings apply and retries are not disabled", async () => {
    const t = await setup();
    mkdirSync(join(t.root, "agent"), { recursive: true });
    writeFileSync(join(t.root, "agent", "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 2, baseDelayMs: 5 } }));
    t.core.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error: try again" }),
      fauxAssistantMessage("recovered"),
    ]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const result = await run.result();
    expectWellFormed(evs, result);
    expect(result.status).toBe("completed");
    expect(result.summary).toBe("recovered");
  });

  test("two ask_owner calls in one message: the published id is the one resume expects", async () => {
    const t = await setup();
    t.core.setResponses([
      fauxAssistantMessage([
        fauxToolCall("ask_owner", { text: "First?" }, { id: "q-a" }),
        fauxToolCall("ask_owner", { text: "Second?" }, { id: "q-b" }),
      ]),
    ]);
    const run = t.adapter.start(spec(), t.ws);
    const evs = await collect(run);
    const waiting = await run.result();
    expectWellFormed(evs, waiting);
    expect(waiting.status).toBe("waiting");
    expect(ofType(evs, "question").map((q) => q.questionId)).toEqual(["q-a"]);
    expect(waiting.question?.questionId).toBe("q-a");
    const results = ofType(evs, "tool_result");
    const qb = must(
      results.find((r) => r.callId === "q-b"),
      "the q-b result",
    );
    expect(qb.isError).toBe(true);
    expect(qb.output).toContain("one question at a time");

    // the unpublished id is refused; the published one is accepted, from a brand-new adapter
    const wrong = t.newAdapter().resume(waiting.handle, spec(), t.ws, { answer: { questionId: "q-b", text: "x" } });
    expect((await wrong.result()).status).toBe("failed");
    await collect(wrong);
    t.core.setResponses([fauxAssistantMessage("thanks")]);
    const ok = t.newAdapter().resume(waiting.handle, spec(), t.ws, { answer: { questionId: "q-a", text: "yes" } });
    await collect(ok);
    expect((await ok.result()).status).toBe("completed");
  });

  test("resume refuses a handle whose session file has another id, another cwd, or never existed", async () => {
    const t = await setup();
    t.core.setResponses([fauxAssistantMessage("first")]);
    const first = t.adapter.start(spec(), t.ws);
    await collect(first);
    const h = (await first.result()).handle;
    const before = readFileSync(h.sessionFile as string, "utf8");

    const fail = async (handle: ResumeHandle, ws = t.ws) => {
      const r = t.newAdapter().resume(handle, spec(), ws, { prompt: "go" });
      await collect(r);
      return r.result();
    };
    const wrongId = await fail({ ...h, sessionId: "00000000-0000-0000-0000-000000000000" });
    expect(wrongId.status).toBe("failed");
    expect(wrongId.summary).toContain("not the handle's");

    const otherWs = { ...t.ws, path: join(t.root, "elsewhere") };
    const wrongCwd = await fail(h, otherWs);
    expect(wrongCwd.status).toBe("failed");
    expect(wrongCwd.summary).toContain("not workspace");

    const gone = await fail({ ...h, sessionFile: join(t.root, "sessions", "never.jsonl") });
    expect(gone.status).toBe("failed");
    expect(gone.summary).toContain("never persisted; start a new session");

    // nothing was written to the real file by the refused resumes
    expect(readFileSync(h.sessionFile as string, "utf8")).toBe(before);
  });

  test("abort during prompt preflight (auth held) runs no model request and no tool", async () => {
    const t = await setup();
    let modelCalls = 0;
    t.core.setResponses([
      () => {
        modelCalls++;
        return fauxAssistantMessage([fauxToolCall("bash", { command: "echo ran > ran.txt" })]);
      },
    ]);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    t.rt.hasConfiguredAuth = () => false;
    t.rt.checkAuth = async () => {
      await gate;
      return { type: "api_key" };
    };
    const run = t.adapter.start(spec(), t.ws);
    const it = run.events[Symbol.asyncIterator]();
    expect((await it.next()).value?.event.type).toBe("session_started");
    await run.abort(); // must settle while auth is still stuck
    const result = await run.result();
    expect(result.status).toBe("aborted");
    release(); // the abandoned prompt now continues its preflight...
    await new Promise((r) => setTimeout(r, 100)); // ...and must hit the run-start guard (negative check needs a grace period)
    expect(modelCalls).toBe(0);
    expect(existsSync(join(t.ws.path, "ran.txt"))).toBe(false);
    const rest: AgentEventEnvelope[] = [];
    for (let n = await it.next(); !n.done; n = await it.next()) rest.push(n.value);
    expect(types(rest)).toEqual(["settled"]);
  });
});

describe("model runtime paths", () => {
  test("without an injected modelRuntime, ModelRuntime.create uses <agentDir>/auth.json and models.json", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agentdir-"));
    roots.push(dir);
    const fake = {} as ModelRuntime;
    const spy = spyOn(ModelRuntime, "create").mockResolvedValue(fake);
    try {
      const adapter = new PiAdapter({ agentDir: dir, sessionDir: join(dir, "sessions") });
      expect(await adapter.modelRuntime()).toBe(fake);
      expect(await adapter.modelRuntime()).toBe(fake);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(must(spy.mock.calls[0], "a create call")[0]).toEqual({
        authPath: join(dir, "auth.json"),
        modelsPath: join(dir, "models.json"),
      });
    } finally {
      spy.mockRestore();
    }
  });
});
