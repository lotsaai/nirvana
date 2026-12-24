import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Workspace } from "@nirvana/workspace";
import { createPiAdapter, readPiTranscript, type PiAdapterOptions } from "./pi.ts";
import type { AgentEvent, AgentSessionId } from "./types.ts";
import { brand } from "../test/helpers.ts";

// pi-ai is not a direct dependency of this package; resolve it relative to pi-coding-agent, which is.
const piCodingAgent = Bun.resolveSync("@earendil-works/pi-coding-agent", import.meta.dir);
// Its types are not resolvable from here either, so this describes the part of its faux provider these tests use.
type ProviderConfig = Parameters<ModelRuntime["registerProvider"]>[1];
interface FauxBlock {
  readonly type: string;
}
interface FauxMessage {
  readonly role: string;
}
type FauxStep = FauxMessage | ((ctx: { messages: FauxMessage[] }) => FauxMessage);
interface FauxCore {
  api: string;
  streamSimple: NonNullable<ProviderConfig["streamSimple"]>;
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

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const root = mkdtempSync(join(tmpdir(), "pi-adapter-test-"));
  roots.push(root);
  const workspace = (name: string): Workspace => {
    const path = join(root, name);
    mkdirSync(path);
    return { driver: "worktree", executionId: brand(name), path, branch: `agent/${name}`, repoPath: root, baseSha: brand("0".repeat(40)) };
  };
  const core = createFauxCore({ provider: "faux", models: [{ id: "m1" }] });
  const modelRuntime = await ModelRuntime.create({
    authPath: join(root, "auth.json"),
    modelsPath: null,
    modelsStorePath: join(root, "models-store.json"),
    refreshOnCreate: false,
  });
  modelRuntime.registerProvider("faux", {
    api: core.api,
    apiKey: "x",
    baseUrl: "http://faux.invalid",
    streamSimple: core.streamSimple,
    models: core.models.map((m) => ({
      id: m.id,
      name: m.id,
      reasoning: false,
      input: ["text"],
      contextWindow: 100000,
      maxTokens: 4096,
      cost: m.cost,
    })),
  });
  const sessionDir = join(root, "sessions");
  const agentDir = join(root, "agent");
  mkdirSync(agentDir);
  const adapter = (over: PiAdapterOptions = {}) => createPiAdapter({ model: "faux/m1", sessionDir, agentDir, modelRuntime, ...over });
  return { root, core, sessionDir, agentDir, modelRuntime, adapter, workspace, ws: workspace("e1") };
}

async function collect(events: AsyncIterable<AgentEvent>, onEvent?: (e: AgentEvent) => void): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of events) {
    out.push(e);
    onEvent?.(e);
  }
  return out;
}
const sessionOf = (events: AgentEvent[]): AgentSessionId => {
  for (const e of events) if (e.type === "status" && e.status === "session_started") return e.sessionId;
  throw new Error("no session");
};
const askFor = (text: string, id: string) => fauxAssistantMessage([fauxToolCall("ask_owner", { text }, { id })]);
/** Answers with `text` and records what the model was sent. */
const capture =
  (text: string, seen: string[]): FauxStep =>
  (ctx) => {
    seen.push(JSON.stringify(ctx.messages));
    return fauxAssistantMessage(text);
  };

test("a run gives the session, the tool call and its result, the usage and last the result", async () => {
  const t = await setup();
  process.env.NIRVANA_WORKER_TOKEN = "s3cret";
  t.core.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi > out.txt; echo [$NIRVANA_WORKER_TOKEN$MARK]" })]),
    fauxAssistantMessage("done"),
  ]);
  const events = await collect(t.adapter({ env: { MARK: "m" } }).start({ prompt: "x" }, t.ws));
  delete process.env.NIRVANA_WORKER_TOKEN;
  expect(events[0]).toMatchObject({ type: "status", status: "session_started", model: "faux/m1" });
  const call = events.find((e) => e.type === "tool_call");
  const result = events.find((e) => e.type === "tool_result");
  expect(result).toMatchObject({ callId: call?.callId as string, isError: false });
  expect(result?.output).toContain("[m]");
  expect(readFileSync(join(t.ws.path, "out.txt"), "utf8")).toBe("hi\n");
  expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
  expect(events.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "done" });
});

test("a tool that prints is told from one that is silent", async () => {
  const t = await setup();
  t.core.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "echo a; sleep 0.3; echo b" }, { id: "c1" })]),
    fauxAssistantMessage("ok"),
  ]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(events).toContainEqual({ type: "status", status: "tool_output", callId: brand("c1") });
});

test("a question ends the run, and the reply continues the session in another workspace from the transcript", async () => {
  const t = await setup();
  t.core.setResponses([askFor("Which db?", "q-1")]);
  const first = await collect(t.adapter().start({ prompt: "do the thing" }, t.ws));
  expect(first.at(-1)).toEqual({ type: "question", questionId: brand("q-1"), text: "Which db?" });
  const id = sessionOf(first);
  const transcript = await readPiTranscript(id, t.ws, t);
  if (!transcript) throw new Error("no transcript");

  const other = t.workspace("e2");
  const seen: string[] = [];
  t.core.setResponses([capture("using pg", seen)]);
  const adapter = t.adapter();
  const events = adapter.resume(id, other, transcript);
  await adapter.answer(brand("q-1"), "pg please");
  const second = await collect(events);
  expect(second.at(-1)).toMatchObject({ outcome: "completed", summary: "using pg" });
  expect(sessionOf(second)).toBe(id);
  expect(seen[0]).toContain("do the thing");
  expect(seen[0]).toContain("pg please");
  expect(await readPiTranscript(id, t.ws, t)).toEqual(transcript); // the first session is unchanged

  // Resumed again after a crash: the reply is in the session, and the transcript does not replace what followed it.
  const again: string[] = [];
  t.core.setResponses([capture("still pg", again)]);
  const third = t.adapter();
  const thirdEvents = third.resume(id, other, transcript);
  await third.answer(brand("q-1"), "pg please");
  expect((await collect(thirdEvents)).at(-1)).toMatchObject({ outcome: "completed" });
  expect(again[0]).toContain("using pg");
  expect(again[0]?.split("pg please")).toHaveLength(2);
  expect(again[0]).toContain("interrupted");
});

test("a reply to another question than the pending one is refused", async () => {
  const t = await setup();
  t.core.setResponses([
    fauxAssistantMessage([
      fauxToolCall("ask_owner", { text: "First?" }, { id: "q-a" }),
      fauxToolCall("ask_owner", { text: "Second?" }, { id: "q-b" }),
    ]),
  ]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(events.at(-1)).toMatchObject({ type: "question", questionId: "q-a" }); // one question at a time
  const adapter = t.adapter();
  const resumed = adapter.resume(sessionOf(events), t.ws);
  await adapter.answer(brand("q-b"), "x");
  expect((await collect(resumed)).at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("q-a") });
});

test("a question in a batch with another tool ends the run after both", async () => {
  const t = await setup();
  t.core.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: "echo x > side.txt" }), fauxToolCall("ask_owner", { text: "Go?" }, { id: "q" })]),
    fauxAssistantMessage("must not run"),
  ]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(events.at(-1)).toMatchObject({ type: "question", questionId: "q" });
  expect(events.filter((e) => e.type === "tool_result")).toHaveLength(2);
  expect(events).not.toContainEqual({ type: "message", text: "must not run" });
});

test("steer reaches a running session, and before a resume it is the message to continue with", async () => {
  const t = await setup();
  const seen: string[] = [];
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.5" })]), capture("ok", seen)]);
  const adapter = t.adapter();
  let steered = Promise.resolve();
  const events = await collect(adapter.start({ prompt: "x" }, t.ws), (e) => {
    if (e.type === "tool_call") steered = adapter.steer("use tabs");
  });
  await steered;
  expect(seen[0]).toContain("use tabs");
  expect(adapter.steer("late")).rejects.toThrow(/ended/u);

  t.core.setResponses([capture("ok", seen)]);
  const next = t.adapter();
  const resumed = next.resume(sessionOf(events), t.ws);
  await next.steer("the command hung");
  await collect(resumed);
  expect(seen[1]).toContain("the command hung");
  expect(seen[1]).not.toContain("interrupted");
});

test("fork copies the history into a new session", async () => {
  const t = await setup();
  t.core.setResponses([fauxAssistantMessage("part one")]);
  const id = sessionOf(await collect(t.adapter().start({ prompt: "x" }, t.ws)));
  const forked = await t.adapter().fork(id);
  expect(forked).not.toBe(id);
  const seen: string[] = [];
  t.core.setResponses([capture("ok", seen)]);
  expect((await collect(t.adapter().resume(forked, t.ws))).at(-1)).toMatchObject({ outcome: "completed" });
  expect(seen[0]).toContain("part one");
});

test("abort ends a run with a hanging tool, and one that has not started", async () => {
  const t = await setup();
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })])]);
  const adapter = t.adapter();
  const events = await collect(adapter.start({ prompt: "x" }, t.ws), (e) => {
    if (e.type === "tool_call") setTimeout(() => void adapter.abort(), 200);
  });
  expect(events.at(-1)).toMatchObject({ type: "result", outcome: "aborted" });
  const early = t.adapter();
  const run = early.start({ prompt: "x" }, t.ws);
  await early.abort();
  expect((await collect(run)).at(-1)).toMatchObject({ outcome: "aborted" });
});

test("abort while the sign-in hangs runs no model request", async () => {
  const t = await setup();
  let calls = 0;
  t.core.setResponses([
    () => {
      calls++;
      return fauxAssistantMessage("x");
    },
  ]);
  let release = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  t.modelRuntime.hasConfiguredAuth = () => false;
  t.modelRuntime.checkAuth = async () => {
    await gate;
    return { type: "api_key" };
  };
  const adapter = t.adapter();
  const events = await collect(adapter.start({ prompt: "x" }, t.ws), () => void adapter.abort());
  expect(events.at(-1)).toMatchObject({ outcome: "aborted" });
  release();
  await Bun.sleep(100);
  expect(calls).toBe(0);
}, 15_000);

test("a tool call in a message that failed is not reported: Pi never runs it", async () => {
  const t = await setup();
  writeFileSync(join(t.agentDir, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 1 } }));
  const options = { stopReason: "error", errorMessage: "overloaded_error: try again" } as const;
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "true" })], options), fauxAssistantMessage("recovered")]);
  const events = await collect(t.adapter().start({ prompt: "go" }, t.ws));
  expect(events.filter((e) => e.type === "tool_call")).toEqual([]);
  expect(events.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "recovered" });
});

test("a model error that Pi retries is a status; one that stays is a failure with its reason", async () => {
  const t = await setup();
  writeFileSync(join(t.agentDir, "settings.json"), JSON.stringify({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 5 } }));
  const error = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error: try again" });
  t.core.setResponses([error, fauxAssistantMessage("recovered")]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(events).toContainEqual(expect.objectContaining({ status: "retrying", attempt: 1 }));
  expect(events.at(-1)).toMatchObject({ outcome: "completed", summary: "recovered" });
  t.core.setResponses([error, error]);
  const failing = await collect(t.adapter().start({ prompt: "x" }, t.workspace("e2")));
  expect(failing.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("overloaded_error") });
});

test("a run that cannot begin is a failure with its reason", async () => {
  const t = await setup();
  const last = async (events: AsyncIterable<AgentEvent>) => (await collect(events)).at(-1);
  expect(await last(t.adapter({ model: "nope/missing" }).start({ prompt: "x" }, t.ws))).toMatchObject({
    summary: expect.stringContaining("nope/missing"),
  });
  expect(await last(t.adapter().resume(brand("no-such-session"), t.ws))).toMatchObject({
    summary: expect.stringContaining("does not exist"),
  });
  mkdirSync(join(t.agentDir, "extensions"));
  writeFileSync(
    join(t.agentDir, "extensions", "e.ts"),
    'export default function (pi: any) { pi.on("session_start", () => { throw new Error("EXT-BOOM"); }); }',
  );
  expect(await last(t.adapter().start({ prompt: "x" }, t.ws))).toMatchObject({
    outcome: "failed",
    summary: expect.stringContaining("EXT-BOOM"),
  });
  expect(readdirSync(t.ws.path)).toEqual([]);
});
