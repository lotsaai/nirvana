import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent } from "@nirvana/agents";
import type { Workspace } from "@nirvana/workspace";
import type { ExecutionId } from "@nirvana/nirvanad/model";
import { brand } from "../../../test/helpers.ts";
import { alive, waitFor } from "../../../test/utils.ts";
import { findRun, openWorkerDb, updateRun } from "../record";
import { runAgent, stopAgent, type RunOptions } from "./index.ts";
import type { Step } from "./scripted-agent.ts";

// Every run is a process of its own.
setDefaultTimeout(60_000);

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

const session: AgentEvent = { type: "status", status: "session_started", sessionId: brand("s1") };
const call: AgentEvent = { type: "tool_call", callId: brand("c1"), name: "bash", input: {} };
const said: AgentEvent = { type: "message", text: "working" };
const usage: AgentEvent = { type: "usage", inputTokens: 10, outputTokens: 1 };
const done: AgentEvent = { type: "result", outcome: "completed", summary: "done" };

function setup(script: Step[][], over: Partial<RunOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "agent-runs-"));
  const path = join(dir, "ws");
  mkdirSync(path);
  const { sqlite, db } = openWorkerDb(join(dir, "worker.db"));
  const executionId = brand<ExecutionId>(Bun.randomUUIDv7());
  const workspace: Workspace = { driver: "worktree", executionId, path, branch: "b", repoPath: dir, baseSha: brand("0".repeat(40)) };
  const options: RunOptions = {
    db,
    executionId,
    role: "job",
    dir: join(dir, "files"),
    agent: "pi",
    workspace,
    begin: async () => ({ prompt: JSON.stringify(script) }),
    idleTimeout: 60,
    credentials: {},
    confirmed: async () => {},
    log: () => {},
    testAgent: join(import.meta.dir, "scripted-agent.ts"),
    ...over,
  };
  cleanup.push(async () => {
    await stopAgent(db, executionId, "job");
    sqlite.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const inputs = () =>
    readFileSync(join(path, "inputs"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
  const row = () => {
    const run = findRun(db, executionId, "job");
    if (!run) throw new Error("no run");
    return run;
  };
  const stop = (stopReason: "cancel" | "stale_lease") => updateRun(db, row(), { stopReason });
  return { options, path, inputs, row, stop, start: () => runAgent(options) };
}

test("a run to its result: what the agent left behind is stopped, also outside its process group", async () => {
  const t = setup([[session, "escape", said, usage, done]]);
  const sessions: string[] = [];
  t.options.onSession = (id) => sessions.push(id);
  const end = { kind: "completed", summary: "done", usage: { input_tokens: 10, output_tokens: 1 } } as const;
  expect(await t.start().end).toEqual(end);
  expect(sessions).toEqual(["s1"]);
  expect(alive(Number(readFileSync(join(t.path, "escaped"), "utf8")))).toBe(false);
  expect(t.row()).toMatchObject({ pid: null, agentSessionId: "s1", end });
  expect(await t.start().end).toEqual(end); // a restarted daemon does not run it again
  expect(t.inputs()).toHaveLength(1);
});

test("a question ends the agent's work, with its options in the text", async () => {
  const t = setup([[session, { type: "question", questionId: brand("q"), text: "Which?", options: ["a", "b"] }]]);
  expect(await t.start().end).toMatchObject({ kind: "question", id: "q", text: "Which?\n- a\n- b" });
});

test("a crashed agent is resumed once the lease is confirmed, and its usage adds up", async () => {
  let confirm = () => {};
  const confirmed = new Promise<void>((resolve) => (confirm = resolve));
  const t = setup(
    [
      [session, usage, "crash"],
      [session, said, usage, done],
    ],
    { confirmed: () => confirmed },
  );
  const run = t.start();
  await waitFor(() => t.row().pid !== null && !alive(t.row().pid as number), "the crash");
  await Bun.sleep(300);
  expect(t.inputs()).toHaveLength(1);
  confirm();
  expect(await run.end).toMatchObject({ kind: "completed", usage: { input_tokens: 20, output_tokens: 2 } });
  expect(t.inputs()).toEqual([["new"], ["s1"]]);
});

test("a hung tool call: the session is resumed with a message that names it", async () => {
  const t = setup(
    [
      [session, call, "hang"],
      [session, said, done],
    ],
    { idleTimeout: 1 },
  );
  expect(await t.start().end).toMatchObject({ kind: "completed" });
  expect(t.inputs()[1]?.[1]).toContain("bash (c1)");
});

test("a tool call that has output does not hang, and a silent agent does", async () => {
  const output: AgentEvent = { type: "status", status: "tool_output", callId: brand("c1") };
  const busy = setup([[session, call, { wait: 600 }, output, { wait: 600 }, output, { wait: 600 }, done]], { idleTimeout: 1 });
  expect(await busy.start().end).toMatchObject({ kind: "completed" });
  expect(busy.inputs()).toHaveLength(1);
  const running: AgentEvent = { type: "status", status: "tool_running", callId: brand("c1"), seconds: 1 };
  const silent = setup(
    [
      [session, said, { wait: 600 }, running, "hang"],
      [session, done],
    ],
    { idleTimeout: 1 },
  );
  expect(await silent.start().end).toMatchObject({ kind: "completed" });
  expect(silent.inputs()[1]).toEqual(["s1"]); // no message: no tool call was hung
});

test("an agent whose session file grows is not hung, although it reports no event", async () => {
  const t = setup([[session, { wait: 2500 }, done]], { idleTimeout: 1 });
  const home = process.env.HOME;
  process.env.HOME = join(t.path, "home");
  const sessions = join(process.env.HOME, ".nirvana/sessions/pi/ws");
  mkdirSync(sessions, { recursive: true });
  const writer = setInterval(() => appendFileSync(join(sessions, "0_s1.jsonl"), "{}\n"), 300);
  try {
    expect(await t.start().end).toMatchObject({ kind: "completed" });
    expect(t.inputs()).toHaveLength(1);
  } finally {
    clearInterval(writer);
    process.env.HOME = home;
  }
});

test("five resumes in a row without progress are the limit, and progress starts the count again", async () => {
  const t = setup([[session, "crash"]]);
  expect(await t.start().end).toMatchObject({ kind: "failed", summary: expect.stringContaining("5 resumes") });
  expect(t.inputs()).toHaveLength(6);
  const c: Step[] = [session, "crash"];
  const progress = setup([c, c, c, c, [session, said, { wait: 200 }, "crash"], c, c, c, [session, done]]);
  expect(await progress.start().end).toMatchObject({ kind: "completed" });
});

test("an error of the harness is a failure with its reason, and so is a crash before there is a session", async () => {
  const t = setup([[session, { type: "result", outcome: "failed", summary: "no credit" }]]);
  expect(await t.start().end).toMatchObject({ kind: "failed", summary: "no credit" });
  expect(await setup([["crash"]]).start().end).toMatchObject({
    kind: "failed",
    summary: expect.stringContaining("before it had a session"),
  });
});

test("a cancel stops the agent for good, also when the daemon restarts before it has taken effect", async () => {
  const t = setup([[session, call, "hang"]]);
  const run = t.start();
  await waitFor(() => t.row().agentSessionId, "the session");
  await run.detach();
  t.stop("cancel");
  const { pid } = t.row();
  expect(await t.start().end).toEqual({ kind: "stopped", reason: "cancel" });
  expect(alive(pid as number)).toBe(false);
  expect(t.inputs()).toHaveLength(1);
});

test("a cancel that comes after the agent's result has no effect, a lost lease does", async () => {
  for (const [reason, kind] of [
    ["cancel", "completed"],
    ["stale_lease", "stopped"],
  ] as const) {
    const t = setup([[session, { wait: 300 }, done, { wait: 60_000 }]]);
    const first = t.start();
    await waitFor(() => t.row().agentSessionId, "the session");
    await first.detach();
    await waitFor(() => readFileSync(join(t.options.dir, "run/events.jsonl"), "utf8").includes("completed"), "the result");
    t.stop(reason);
    expect((await t.start().end).kind).toBe(kind);
  }
});

test("a restarted daemon follows the agent that kept running", async () => {
  const t = setup([[session, { wait: 1000 }, said, done]]);
  const first = t.start();
  await waitFor(() => t.row().agentSessionId, "the session");
  await first.detach();
  const { pid } = t.row();
  await Bun.sleep(200);
  expect(alive(pid as number)).toBe(true);
  expect(await t.start().end).toMatchObject({ kind: "completed" });
  expect(t.inputs()).toHaveLength(1);
});

test("a message about a hung tool call is given once", async () => {
  const t = setup(
    [
      [session, call, "hang"],
      [session, said, { wait: 300 }, "crash"],
      [session, done],
    ],
    { idleTimeout: 1 },
  );
  expect(await t.start().end).toMatchObject({ kind: "completed" });
  expect(t.inputs().map((i) => i.length)).toEqual([1, 2, 1]);
});

test("an agent that was ended from outside is resumed", async () => {
  const t = setup([
    [session, said, "hang"],
    [session, done],
  ]);
  const run = t.start();
  await waitFor(() => t.row().agentSessionId, "the session");
  process.kill(t.row().pid as number, "SIGTERM"); // as at a shutdown of the machine
  expect(await run.end).toMatchObject({ kind: "completed" });
});

test("a cancel that comes while the input is fetched starts no agent", async () => {
  let give = () => {};
  const fetched = new Promise<void>((resolve) => (give = resolve));
  const t = setup([[session, done]], { begin: () => fetched.then(() => ({ prompt: "[]" })) });
  const run = t.start();
  await waitFor(() => t.row(), "the run");
  t.stop("cancel");
  give();
  expect(await run.end).toEqual({ kind: "stopped", reason: "cancel" });
  expect(t.row().agentSessionId).toBeNull();
});
