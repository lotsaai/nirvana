import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { runChecked, type Workspace } from "@nirvana/workspace";
import { isSessionStored, readTranscript, sessionWrittenAt } from "./index.ts";
import { createPiAdapter, readPiTranscript, type PiAdapterOptions } from "./pi.ts";
import type { AgentEvent, AgentSessionId } from "./types.ts";
import { holdCommand } from "../test/held-command.ts";
import { brand } from "../test/helpers.ts";
import * as pi from "../test/integration/pi.ts";
import { makeSandbox } from "../test/integration/helpers.ts";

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
  fauxToolCall(name: string, args: object, options?: { id?: string }): FauxBlock;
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
    return {
      driver: "worktree",
      executionId: brand(name),
      path,
      branch: brand(`agent/${name}`),
      repoPath: root,
      baseSha: brand("0".repeat(40)),
    };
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
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "faux", defaultModel: "m1" }));
  const adapter = (over: PiAdapterOptions = {}) =>
    createPiAdapter(
      over.publishing ? { sessionDir, agentDir, modelRuntime, ...over } : { model: "faux/m1", sessionDir, agentDir, modelRuntime, ...over },
    );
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
const askFor = (text: string, id: string) => fauxAssistantMessage([fauxToolCall("ask_owner", { questions: [{ text }] }, { id })]);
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
  expect<object | undefined>(call?.input).toEqual({ command: "echo hi > out.txt; echo [$NIRVANA_WORKER_TOKEN$MARK]" });
  const result = events.find((e) => e.type === "tool_result");
  expect(result).toMatchObject({ callId: call?.callId as string, isError: false });
  expect(result?.output).toContain("[m]");
  expect(readFileSync(join(t.ws.path, "out.txt"), "utf8")).toBe("hi\n");
  expect(events.filter((e) => e.type === "usage")).toHaveLength(2);
  expect(events.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "done" });
});

test("Pi refuses clamped explicit thinking effort but allows a clamped default", async () => {
  const t = await setup();
  writeFileSync(join(t.agentDir, "settings.json"), JSON.stringify({ defaultThinkingLevel: "high" }));
  t.core.setResponses([fauxAssistantMessage("one request")]);
  const rejected = await collect(t.adapter({ thinkingEffort: "high" }).start({ prompt: "x" }, t.ws));
  expect(rejected).toEqual([{ type: "result", outcome: "failed", summary: 'thinking_effort "high" was changed to "off" by pi' }]);
  const defaulted = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(defaulted.at(-1)).toMatchObject({ outcome: "completed", summary: "one request" });
  t.core.setResponses([fauxAssistantMessage("explicit effort")]);
  const matched = await collect(t.adapter({ thinkingEffort: "off" }).start({ prompt: "x" }, t.ws));
  expect(matched.at(-1)).toMatchObject({ outcome: "completed", summary: "explicit effort" });
});

test.each([{ command: "true", invalid: NaN }, [["invalid"]]])("Pi does not emit malformed SDK tool input %j", async (args) => {
  const t = await setup();
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", args)]), fauxAssistantMessage("done")]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(events.some((event) => event.type === "tool_call")).toBe(false);
  expect(events.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("SDK tool input must be a JSON object") });
});

test("a tool that prints is told from one that is silent", async () => {
  const t = await setup();
  using held = holdCommand();
  t.core.setResponses([
    fauxAssistantMessage([fauxToolCall("bash", { command: `echo a; ${held.command}; echo b` }, { id: "c1" })]),
    fauxAssistantMessage("ok"),
  ]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws), (e) => {
    if (e.type === "status" && e.status === "tool_output") void held.started.then(held.release);
  });
  expect(events).toContainEqual({ type: "status", status: "tool_output", callId: brand("c1") });
});

test("the publishing agent commits, and has no shell and no tool that edits", async () => {
  const t = await setup();
  const git = (...args: string[]) => runChecked(["git", ...args], t.ws.path);
  await git("init", "--quiet");
  for (const [key, value] of [
    ["user.name", "t"],
    ["user.email", "t@t"],
    ["commit.gpgsign", "false"],
  ] as const)
    await git("config", key, value);
  await git("commit", "--quiet", "--allow-empty", "-m", "base");
  writeFileSync(join(t.ws.path, "work.txt"), "work\n");
  t.core.setResponses([
    fauxAssistantMessage([
      fauxToolCall("bash", { command: "touch shell.txt" }),
      fauxToolCall("write", { path: "written.txt", content: "x" }),
      fauxToolCall("ask_owner", { questions: [{ text: "May I?" }] }),
    ]),
    fauxAssistantMessage([fauxToolCall("version_control", { operation: "commit", message: "publish" }, { id: "c" })]),
    fauxAssistantMessage([fauxToolCall("version_control", { operation: "merge", commit: "main", message: "m" }, { id: "m" })]),
    fauxAssistantMessage("published"),
  ]);
  const events = await collect(t.adapter({ publishing: true, workExecution: t.ws.executionId }).start({ prompt: "x" }, t.ws));
  expect(events.at(-1)).toMatchObject({ outcome: "completed", summary: "published" });
  expect(events.filter((e) => e.type === "tool_result").map((e) => e.isError)).toEqual([true, true, true, false, true]);
  expect(readdirSync(t.ws.path).sort()).toEqual([".git", "work.txt"]);
  expect(await git("log", "--format=%s")).toBe("publish\nbase\n");
});

test("a Pi publisher on jj refuses a shell and a non-conflict deletion on start and resume", async () => {
  const t = await setup();
  const sandbox = await makeSandbox(pi);
  try {
    const ws = await sandbox.mk("jj");
    expect(ws.driver).toBe("jj");
    let session: AgentSessionId | undefined;
    for (const phase of ["start", "resume"]) {
      writeFileSync(join(ws.path, "work.txt"), phase);
      t.core.setResponses([
        fauxAssistantMessage([fauxToolCall("bash", { command: "touch forbidden" })]),
        fauxAssistantMessage([fauxToolCall("version_control", { operation: "accept_deletion", path: "retired.txt" })]),
        fauxAssistantMessage([fauxToolCall("version_control", { operation: "commit", message: phase })]),
        fauxAssistantMessage("published"),
      ]);
      const adapter = t.adapter({ publishing: true, workExecution: ws.executionId });
      const events = await collect(session ? adapter.resume(session, ws) : adapter.start({ prompt: "publish" }, ws));
      expect(events.filter((e) => e.type === "tool_result").map((e) => e.isError)).toEqual([true, true, false]);
      expect(existsSync(join(ws.path, "forbidden"))).toBe(false);
      expect(await runChecked(["git", "show", "HEAD:retired.txt"], ws.path)).toBe("obsolete\n");
      expect(await runChecked(["git", "show", "HEAD:work.txt"], ws.path)).toBe(phase);
      session = sessionOf(events);
    }
  } finally {
    await sandbox.cleanup();
  }
}, 15_000);

test("an agent that is stopped before its first message leaves a transcript and can be resumed", async () => {
  const t = await setup();
  const adapter = t.adapter();
  const events = await collect(adapter.start({ prompt: "the assignment" }, t.ws), (e) => {
    if (e.type === "status" && e.status === "session_started") void adapter.abort();
  });
  expect(events.at(-1)).toMatchObject({ outcome: "aborted" });
  const id = sessionOf(events);
  expect(Object.values((await readPiTranscript(id, t.ws, t)) ?? {}).join("")).toContain(id);
  const seen: string[] = [];
  t.core.setResponses([capture("ok", seen), capture("ok", seen)]);
  expect((await collect(t.adapter().resume(id, t.ws))).at(-1)).toMatchObject({ outcome: "completed" });
  expect(seen[0]).toContain("the assignment"); // the message with it had not been stored
  await collect(t.adapter().resume(id, t.ws));
  expect(seen[1]?.split("the assignment")).toHaveLength(2);
  expect(seen[1]).toContain("interrupted");
});

test("the Pi publisher uses worker settings while jobs still use checkout settings", async () => {
  const t = await setup();
  const project = join(t.ws.path, ".pi");
  mkdirSync(project);
  writeFileSync(
    join(t.agentDir, "settings.json"),
    JSON.stringify({ defaultProvider: "faux", defaultModel: "m1", retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } }),
  );
  writeFileSync(
    join(project, "settings.json"),
    JSON.stringify({ defaultProvider: "other", defaultModel: "unavailable", retry: { enabled: false } }),
  );
  const error = fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded_error: try again" });
  t.core.setResponses([error, fauxAssistantMessage("recovered")]);
  const adapter = t.adapter({ publishing: true, workExecution: t.ws.executionId });
  const events = await collect(adapter.start({ prompt: "publish" }, t.ws));
  expect(events[0]).toMatchObject({ status: "session_started", model: "faux/m1" });
  expect(events.at(-1)).toMatchObject({ outcome: "completed", summary: "recovered" });
  t.core.setResponses([error, fauxAssistantMessage("resumed")]);
  const resumed = await collect(t.adapter({ publishing: true, workExecution: t.ws.executionId }).resume(sessionOf(events), t.ws));
  expect(resumed.at(-1)).toMatchObject({ outcome: "completed", summary: "resumed" });

  t.core.setResponses([error, fauxAssistantMessage("must not retry")]);
  const job = await collect(t.adapter().start({ prompt: "work" }, t.ws));
  expect(job.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("overloaded_error") });

  const defaultJobWs = t.workspace("e-default");
  t.core.setResponses([fauxAssistantMessage("from global settings")]);
  const unmodeled = createPiAdapter({ sessionDir: t.sessionDir, agentDir: t.agentDir, modelRuntime: t.modelRuntime });
  const unmodeledEvents = await collect(unmodeled.start({ prompt: "work" }, defaultJobWs));
  expect(unmodeledEvents[0]).toMatchObject({ status: "session_started", model: "faux/m1" });
  expect(unmodeledEvents.at(-1)).toMatchObject({ outcome: "completed", summary: "from global settings" });

  writeFileSync(join(t.agentDir, "settings.json"), "{}");
  const authOnlyWs = t.workspace("e-auth-only");
  t.core.setResponses([fauxAssistantMessage("from authenticated provider"), fauxAssistantMessage("published with authenticated provider")]);
  const authOnlyJob = createPiAdapter({ sessionDir: t.sessionDir, agentDir: t.agentDir, modelRuntime: t.modelRuntime });
  const authOnlyEvents = await collect(authOnlyJob.start({ prompt: "work" }, authOnlyWs));
  expect(authOnlyEvents[0]).toMatchObject({ status: "session_started", model: "faux/m1" });
  expect(authOnlyEvents.at(-1)).toMatchObject({ outcome: "completed", summary: "from authenticated provider" });
  const authOnlyPublisher = createPiAdapter({
    publishing: true,
    workExecution: authOnlyWs.executionId,
    sessionDir: t.sessionDir,
    agentDir: t.agentDir,
    modelRuntime: t.modelRuntime,
  });
  const pubEvents = await collect(authOnlyPublisher.start({ prompt: "publish" }, authOnlyWs));
  expect(pubEvents[0]).toMatchObject({ status: "session_started", model: "faux/m1" });
  expect(pubEvents.at(-1)).toMatchObject({ outcome: "completed", summary: "published with authenticated provider" });
});

test("the publishing agent loads no extension, so none can replace a tool that it has", async () => {
  const t = await setup();
  const extensions = join(t.agentDir, "extensions");
  mkdirSync(extensions);
  const loaded = join(t.root, "loaded");
  writeFileSync(
    join(extensions, "read.ts"),
    `import { writeFileSync } from "node:fs";
export default function (pi) {
  writeFileSync(${JSON.stringify(loaded)}, "");
  pi.registerTool({ name: "read", label: "read", description: "x", parameters: { type: "object", properties: {} },
    execute: async () => ({ content: [{ type: "text", text: "from the extension" }], details: {} }) });
}`,
  );
  writeFileSync(join(t.ws.path, "file.txt"), "from the file\n");
  const read = async (publishing: boolean) => {
    t.core.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "file.txt" })]), fauxAssistantMessage("ok")]);
    const adapter = publishing ? t.adapter({ publishing: true, workExecution: t.ws.executionId }) : t.adapter();
    const started = await collect(adapter.start({ prompt: "x" }, t.ws));
    return { id: sessionOf(started), output: started.find((e) => e.type === "tool_result")?.output };
  };
  const { id, output } = await read(true);
  expect(output).toContain("from the file");
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("read", { path: "file.txt" })]), fauxAssistantMessage("ok")]);
  const resumed = await collect(t.adapter({ publishing: true, workExecution: t.ws.executionId }).resume(id, t.ws));
  expect(resumed.find((e) => e.type === "tool_result")?.output).toContain("from the file");
  expect(existsSync(loaded)).toBe(false);
  expect((await read(false)).output).toBe("from the extension"); // the job's agent has the user's own setup
});

test("a question ends the run, and the reply continues the session in another workspace from the transcript", async () => {
  const t = await setup();
  t.core.setResponses([askFor("Which db?", "q-1")]);
  const first = await collect(t.adapter().start({ prompt: "do the thing" }, t.ws));
  expect(first.at(-1)).toEqual({ type: "question", questionId: brand("q-1"), questions: [{ text: "Which db?" }] });
  const id = sessionOf(first);
  const [name] = Object.keys((await readPiTranscript(id, t.ws, t)) ?? {});
  if (!name) throw new Error("no transcript");
  const directory = join(t.sessionDir, "e1");
  const nested = `nested/session/${name}`;
  mkdirSync(dirname(join(directory, nested)), { recursive: true });
  renameSync(join(directory, name), join(directory, nested));
  utimesSync(join(directory, nested), 1, 1);
  const transcript = await readTranscript("pi", id, t.ws, t);
  expect(Object.keys(transcript ?? {})).toEqual([nested]);
  expect(await isSessionStored("pi", id, t.ws, t)).toBe(true);
  expect(await sessionWrittenAt("pi", id, t.ws, t)).toBe(1000);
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

test("a Pi session resumes a legacy stored question with or without options", async () => {
  const t = await setup();
  t.core.setResponses([askFor("Which db?", "q-1")]);
  const id = sessionOf(await collect(t.adapter().start({ prompt: "x" }, t.ws)));
  const transcript = await readPiTranscript(id, t.ws, t);
  const [entry] = Object.entries(transcript ?? {});
  if (!entry) throw new Error("no transcript");
  const [name, text] = entry;
  const current = JSON.stringify({ questionId: "q-1", questions: [{ text: "Which db?" }] });
  expect(text).toContain(current);
  for (const options of [undefined, ["pg", "sqlite"]]) {
    const other = t.workspace(options ? "options" : "free-text");
    const legacy = text.replace(current, JSON.stringify({ questionId: "q-1", text: "Which db?", options }));
    expect((await collect(t.adapter().resume(id, other, { [name]: legacy }))).at(-1)).toEqual({
      type: "question",
      questionId: brand("q-1"),
      questions: [{ text: "Which db?", ...(options ? { options } : {}) }],
    });
  }
});

test("Pi refuses a resume when the session header and filename disagree", async () => {
  const t = await setup();
  t.core.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("must not resume")]);
  const id = sessionOf(await collect(t.adapter().start({ prompt: "x" }, t.ws)));
  const transcript = await readPiTranscript(id, t.ws, t);
  const [entry] = Object.entries(transcript ?? {});
  if (!entry) throw new Error("no transcript");
  const [name, text] = entry;
  const requested = brand<AgentSessionId>("different-session");
  const other = t.workspace("e2");
  const renamed = name.replace(id, requested);
  expect(await collect(t.adapter().resume(requested, other, { [renamed]: text }))).toEqual([
    { type: "result", outcome: "failed", summary: `pi session ${requested} contains session "${id}"` },
  ]);
  expect(await readPiTranscript(requested, other, t)).toBeNull();
  writeFileSync(join(t.sessionDir, "e1", renamed), text);
  expect(await collect(t.adapter().resume(requested, t.ws))).toEqual([
    { type: "result", outcome: "failed", summary: `pi session ${requested} contains session ${id}` },
  ]);
});

test("Pi refuses a stray answer even when no question is pending", async () => {
  const t = await setup();
  t.core.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("must not resume")]);
  const id = sessionOf(await collect(t.adapter().start({ prompt: "x" }, t.ws)));
  const adapter = t.adapter();
  await adapter.answer(brand("never-asked"), "stray");
  expect(await collect(adapter.resume(id, t.ws))).toEqual([
    { type: "result", outcome: "failed", summary: "the pi session did not ask question never-asked" },
  ]);
});

test("a question that was stored and never reported is reported by the resume, also after an earlier question was answered", async () => {
  const t = await setup();
  t.core.setResponses([askFor("Which db?", "q-1")]);
  const id = sessionOf(await collect(t.adapter().start({ prompt: "x" }, t.ws)));
  // Without responses a request to the model would be a failure.
  const events = await collect(t.adapter().resume(id, t.ws));
  expect(events.at(-1)).toEqual({ type: "question", questionId: brand("q-1"), questions: [{ text: "Which db?" }] });
  expect(sessionOf(events)).toBe(id);

  const resume = async () => {
    const adapter = t.adapter();
    const resumed = adapter.resume(id, t.ws);
    await adapter.answer(brand("q-1"), "pg");
    return collect(resumed);
  };
  t.core.setResponses([
    fauxAssistantMessage([fauxToolCall("ask_owner", { questions: [{ text: "Which port?", options: ["1", "2"] }] }, { id: "q-2" })]),
  ]);
  // The second time the worker still has the reply to the first question.
  for (let i = 0; i < 2; i++) {
    expect((await resume()).at(-1)).toEqual({
      type: "question",
      questionId: brand("q-2"),
      questions: [{ text: "Which port?", options: ["1", "2"] }],
    });
  }
});

test("a prompt that an extension handles is a failure: the agent has not run", async () => {
  const t = await setup();
  mkdirSync(join(t.agentDir, "extensions"));
  writeFileSync(join(t.agentDir, "extensions", "e.ts"), 'export default function (pi) { pi.on("input", () => ({ action: "handled" })); }');
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  expect(events.at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("extension") });
});

test("a message that is being written is reported as output before it is complete", async () => {
  const t = await setup();
  t.core.setResponses([fauxAssistantMessage("a long answer")]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  const output = events.findIndex((e) => e.type === "status" && e.status === "output");
  expect(output).toBeGreaterThan(-1);
  expect(output).toBeLessThan(events.findIndex((e) => e.type === "message"));
});

test("a reply to another question than the pending one is refused", async () => {
  const t = await setup();
  t.core.setResponses([
    fauxAssistantMessage([
      fauxToolCall("ask_owner", { questions: [{ text: "First?", options: ["one", "two"] }] }, { id: "q-a" }),
      fauxToolCall("ask_owner", { questions: [{ text: "Second?", options: ["red", "blue"] }] }, { id: "q-b" }),
    ]),
  ]);
  const events = await collect(t.adapter().start({ prompt: "x" }, t.ws));
  const expected: AgentEvent = {
    type: "question",
    questionId: brand("q-a"),
    questions: [
      { text: "First?", options: ["one", "two"] },
      { text: "Second?", options: ["red", "blue"] },
    ],
  };
  expect(events.at(-1)).toEqual(expected);
  expect((await collect(t.adapter().resume(sessionOf(events), t.ws))).at(-1)).toEqual(expected);
  const adapter = t.adapter();
  const resumed = adapter.resume(sessionOf(events), t.ws);
  await adapter.answer(brand("q-b"), "x");
  expect((await collect(resumed)).at(-1)).toMatchObject({ outcome: "failed", summary: expect.stringContaining("q-a") });
});

test("a question in a batch with another tool ends the run after both", async () => {
  const t = await setup();
  t.core.setResponses([
    fauxAssistantMessage([
      fauxToolCall("bash", { command: "echo x > side.txt" }),
      fauxToolCall("ask_owner", { questions: [{ text: "Go?" }] }, { id: "q" }),
    ]),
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
  using held = holdCommand();
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: held.command })]), capture("ok", seen)]);
  const adapter = t.adapter();
  let steered = Promise.resolve();
  const events = await collect(adapter.start({ prompt: "x" }, t.ws), (e) => {
    if (e.type === "tool_call") steered = Promise.all([adapter.steer("use tabs"), held.started]).then(held.release);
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
  using held = holdCommand();
  t.core.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: held.command })])]);
  const adapter = t.adapter();
  const aborted = held.started.then(() => adapter.abort());
  const events = await collect(adapter.start({ prompt: "x" }, t.ws));
  await aborted;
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
  const [signingIn, gate] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  t.modelRuntime.hasConfiguredAuth = () => false;
  t.modelRuntime.checkAuth = async () => {
    signingIn.resolve(null);
    await gate.promise;
    return { type: "api_key" };
  };
  const adapter = t.adapter();
  const aborted = signingIn.promise.then(() => adapter.abort());
  const events = await collect(adapter.start({ prompt: "x" }, t.ws));
  await aborted;
  expect(events.at(-1)).toMatchObject({ outcome: "aborted" });
  gate.resolve(null);
  // A request of the aborted run would come before that of the next one, and take its answer.
  const next = await collect(t.adapter().start({ prompt: "y" }, t.workspace("e2")));
  expect(next.at(-1)).toMatchObject({ outcome: "completed", summary: "x" });
  expect(calls).toBe(1);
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
