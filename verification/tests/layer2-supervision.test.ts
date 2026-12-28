import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { branchName, encodeDef, toolInput } from "@nirvana/wire";
import type { AgentEvent } from "@nirvana/wire";
import { type AgentRun, type AgentStep, type CallFault, detachedPids, SCRIPTED_AGENT } from "../src/index.ts";
import { useCleanup } from "./helpers.ts";
import { only } from "./layer1-helpers.ts";
import {
  asks,
  checkpointOf,
  crash,
  done,
  emit,
  eventsOf,
  expectCleaned,
  fails,
  hang,
  jobRuns,
  MAIN,
  methodsOf,
  PUBLISH,
  publisherRuns,
  say,
  SCRIPT,
  session,
  startWorld,
  textOf,
  until,
  WORK,
} from "./layer2-helpers.ts";

setDefaultTimeout(30_000);
const defer = useCleanup();
const CALL: AgentStep = emit({ type: "tool_call", call_id: "call-7", name: "bash", input: toolInput('{"command":"make"}') });
const DONE: AgentRun = { steps: [], end: done() };
const CRASH: AgentRun = { steps: [], end: crash };

test("the agent is told all that the job says, and works in the workspace", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const usage = (input_tokens: number) => emit({ type: "usage", input_tokens, output_tokens: 2, cost_usd: 0.5 });
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), usage(3), usage(4)], end: done() })] });
  const { last } = await settled(await create(undefined, { prompt: "Fix it", model: "opus", thinking_effort: "high" }));
  const command = only(worker.runsOf("job", last.id));
  expect(command).toMatchObject({ mode: "start", role: "job", agent: "claude", prompt: "Fix it", model: "opus", thinking_effort: "high" });
  expect(command.workspace).toBe(last.workspace?.path ?? "");
  expect(command).not.toHaveProperty("session_id");
  expect(last.result?.usage).toEqual({ input_tokens: 7, output_tokens: 4, cost_usd: 1 });
});

test("the agent does not see the token of the worker, and every process of it is stopped at the end", async () => {
  const { run, admin, startWorker, create, executionOf, statusIs, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), { kind: "spawn_detached" }], end: hang })] });
  const job = await create();
  await statusIs(job, "running");
  await until("the detached process", () => (detachedPids(worker.stateDir).length > 0 ? true : null));
  const { id } = await executionOf(job);
  const processes = run.findProcesses();
  expect(processes.length).toBeGreaterThanOrEqual(2);
  for (const { pid } of processes) expect(readFileSync(`/proc/${pid}/environ`, "utf8")).not.toContain("NIRVANA_WORKER_TOKEN");
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
  await expectCleaned(run, worker, id);
});

test("a process that the agent has left behind is gone before the publishing agent starts", async () => {
  const { run, startWorker, create, executionOf, settled } = await startWorld(defer);
  const steps: AgentStep[] = [...WORK.steps, { kind: "spawn_detached" }];
  const publisher = publisherRuns({ steps: [session("p")], end: hang }, { ...PUBLISH, steps: PUBLISH.steps.slice(1) });
  const worker = await startWorker({ script: [jobRuns({ steps, end: done() }), publisher] });
  const job = await create(undefined, { idle_timeout: 1 });
  const { id } = await executionOf(job);
  await until("the publishing agent", () => (worker.runsOf("publishing", id).length > 0 ? true : null));
  const left = only(detachedPids(worker.stateDir));
  expect(run.findProcesses().map(({ pid }) => pid)).not.toContain(left);
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  await expectCleaned(run, worker, last.id);
});

test("a process that does not name its execution is stopped with the process group of the agent, which has ended", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const steps: AgentStep[] = [session(), { kind: "spawn_unmarked" }];
  const worker = await startWorker({ script: [jobRuns({ steps, end: done() })] });
  defer(() => {
    for (const pid of detachedPids(worker.stateDir)) Bun.spawnSync(["kill", "-9", String(pid)]);
  });
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  expect(existsSync(`/proc/${only(detachedPids(worker.stateDir))}`)).toBe(false);
});

test("a process that names nothing but its execution is found, and stopped", async () => {
  const { run, admin, startWorker, create, executionOf, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), { kind: "spawn_stripped" }], end: hang })] });
  defer(() => {
    for (const pid of detachedPids(worker.stateDir)) Bun.spawnSync(["kill", "-9", String(pid)], { stderr: "ignore" });
  });
  const job = await create();
  const { id } = await executionOf(job);
  const pid = await until("the process", () => detachedPids(worker.stateDir)[0] ?? null);
  expect(readFileSync(`/proc/${pid}/environ`, "utf8")).not.toContain(run.dir);
  expect(run.findProcesses()).toContainEqual({ pid, executionId: id });
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
  await expectCleaned(run, worker, id);
  expect(existsSync(`/proc/${pid}`)).toBe(false);
});

test("a process that only names the execution in its arguments is left alone", async () => {
  const { admin, startWorker, create, executionOf, statusIs, settled } = await startWorld(defer);
  await startWorker({ script: [jobRuns({ steps: [session()], end: hang })] });
  const job = await create();
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  const command = [process.execPath, "-e", "setInterval(() => {}, 1000)", `NIRVANA_EXECUTION_ID=${id}`];
  const bystander = Bun.spawn(command, { env: { PATH: process.env.PATH }, stdio: ["ignore", "ignore", "ignore"] });
  defer(() => bystander.kill("SIGKILL"));
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
  expect([bystander.exitCode, bystander.signalCode]).toEqual([null, null]);
});

test("a crashed agent is resumed in its session, and the whole transcript is stored", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const runs = [{ steps: [session(), say("One")], end: crash }, { steps: [say("Two")], end: { kind: "exit", code: 0 } as const }, DONE];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "completed", agent_session_id: "session-1" });
  const commands = worker.runsOf("job", last.id);
  expect(commands.map(({ mode, session_id }) => [mode, session_id])).toEqual([
    ["start", undefined],
    ["resume", "session-1"],
    ["resume", "session-1"],
  ]);
  expect(eventsOf(await checkpointOf(worker, last.id))).toEqual(["status", "message", "message", "result"]);
  expect(worker.proxy.callsOf("job_started")).toHaveLength(1);
});

test("a hung tool call is stopped, and the resumed agent is told which one it was", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const running = emit({ type: "status", status: "tool_running", call_id: "call-7", seconds: 1 });
  const runs = [
    { steps: [session(), CALL, running], end: hang },
    { steps: [{ kind: "await_steer" } as const, say("I see")], end: done() },
  ];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const { last } = await settled(await create(undefined, { idle_timeout: 1 }));
  expect(last.result?.reason).toBe("completed");
  const steer = only(worker.steersOf(last.id));
  expect(steer).toContain("bash");
  expect(steer).toContain("call-7");
  // It ended by abort, and not by a signal.
  expect(eventsOf(await checkpointOf(worker, last.id))).toEqual(["status", "tool_call", "result", "message", "result"]);
});

test("an agent that hangs without a tool call is resumed without a word", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const result = emit({ type: "tool_result", call_id: "call-7", output: "ok" });
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), CALL, result], end: hang }, DONE)] });
  const { last } = await settled(await create(undefined, { idle_timeout: 1 }));
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", last.id)).toHaveLength(2);
  expect(worker.steersOf(last.id)).toEqual([]);
});

test("a hung agent is recovered offline, and a crashed one waits for the lease", async () => {
  const { startWorker, create, statusIs, executionOf, settled } = await startWorld(defer, { leaseTtlSeconds: 30 });
  const runs = [{ steps: [session(), CALL], end: hang }, { steps: [{ kind: "await_steer" } as const], end: crash }, DONE];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const job = await create(undefined, { idle_timeout: 1 });
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  await worker.proxy.goOffline();
  await until("the resumed run", () => (worker.steersOf(id).length > 0 ? true : null));
  await Bun.sleep(500);
  expect(worker.runsOf("job", id)).toHaveLength(2);
  await worker.proxy.goOnline();
  expect((await settled(job)).last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", id)).toHaveLength(3);
});

test("five resumes in a row are allowed, and a sixth is not", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ ...CRASH, steps: [session()] }, CRASH, CRASH, CRASH, CRASH, CRASH, DONE)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", agent_session_id: "session-1", summary: expect.stringContaining("5 resumes") });
  expect(worker.runsOf("job", last.id)).toHaveLength(6);
  // The agent has reported no outcome, so the checkpoint has none.
  expect(await checkpointOf(worker, last.id)).toMatchObject({ bundle: { kind: "absent" }, result: null });
});

test("progress starts the count of resumes again", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const runs = [
    { steps: [session()], end: crash },
    CRASH,
    CRASH,
    CRASH,
    CRASH,
    { steps: [say("On")], end: crash },
    CRASH,
    CRASH,
    CRASH,
    CRASH,
    DONE,
  ];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", last.id)).toHaveLength(11);
});

test("the result of a tool starts the count of resumes again", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const result = emit({ type: "tool_result", call_id: "call-7", output: "ok" });
  const runs = [{ ...CRASH, steps: [session()] }, CRASH, CRASH, CRASH, CRASH, { ...CRASH, steps: [result] }, CRASH, DONE];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", last.id)).toHaveLength(8);
});

test("an agent that is silent but writes to its session is not hung", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), { kind: "write_session", for_ms: 2500 }], end: done() })] });
  const { last } = await settled(await create(undefined, { idle_timeout: 1 }));
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", last.id)).toHaveLength(1);
});

test("an agent that has not saved its session fails the job, and no empty transcript is stored", async () => {
  const { remote, startWorker, create, settled } = await startWorld(defer);
  const unsaved = { ...WORK, steps: [session("session-1", false), ...WORK.steps.slice(1)] };
  const worker = await startWorker({ script: [jobRuns(unsaved), publisherRuns(PUBLISH)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("session") });
  expect(worker.proxy.transfers).toEqual([]);
  expect(await remote.branches()).toEqual([MAIN]);
});

test("an agent that ends without a session fails the job", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns(CRASH, DONE)] });
  const { last } = await settled(await create());
  expect(last).toMatchObject({ agent: null, workspace: null, result: { reason: "failed", agent: "claude", agent_session_id: null } });
  expect(worker.runsOf("job", last.id)).toHaveLength(1);
  expect(worker.proxy.transfers).toEqual([]);
});

test("an error of the harness fails the job at once, and only the transcript is stored, as it is", async () => {
  const { startWorker, create, settled, base } = await startWorld(defer);
  const usage = emit({ type: "usage", input_tokens: 3, output_tokens: 2 });
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), say("On it"), usage], end: fails("Out of credit") }, DONE)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit", usage: { input_tokens: 3, output_tokens: 2 } });
  expect(last.result).not.toHaveProperty("question");
  expect(worker.runsOf("job", last.id)).toHaveLength(1);
  const events: AgentEvent[] = [
    { type: "status", status: "session_started", session_id: "session-1" },
    { type: "message", text: "On it" },
    { type: "result", outcome: "error", error: "Out of credit" },
  ];
  const transcript = events.map((event) => `${encodeDef("AgentEvent", event)}\n`).join("");
  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ base, bundle: { kind: "absent" }, result: null });
  expect([...stored.transcript].map(([path, bytes]) => [path, textOf(bytes)])).toEqual([["session-1.jsonl", transcript]]);
});

test("an error of the harness without a saved session stores nothing", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session("session-1", false)], end: fails("Out of credit") })] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit", agent_session_id: "session-1" });
  expect(worker.proxy.transfers).toEqual([]);
});

test("a transcript is stored also when the agent failed before it reported its session", async () => {
  const { run, startWorker, create, settled } = await startWorld(defer);
  const agentBin = join(run.dir, "early-agent");
  const script = [
    "read -r command",
    `dir=$(printf '%s' "$command" | sed -E 's/.*"session_dir":"([^"]*)".*/\\1/')`,
    `mkdir -p "$dir" && printf 'raw \\001 text' > "$dir/early"`,
    `echo '{"type":"result","outcome":"error","error":"Out of credit"}'`,
  ];
  await writeFile(agentBin, `#!/bin/sh\n${script.join("\n")}\n`, { mode: 0o755 });
  const worker = await startWorker({ agentBin });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit", agent_session_id: null });
  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ bundle: { kind: "absent" }, result: null });
  expect([...stored.transcript].map(([path, bytes]) => [path, textOf(bytes)])).toEqual([["early", "raw \u0001 text"]]);
});

test("a model that the harness does not know is named with the harness", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  await startWorker({ script: [jobRuns({ steps: [], end: fails("unknown model") })] });
  const { last } = await settled(await create(undefined, { model: "gpt-0" }));
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringMatching(/claude.*gpt-0.*unknown model/u) });
});

test("a transcript that cannot be stored leaves a failed job failed", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: fails("Out of credit") })] });
  worker.proxy.failTransfers("PUT", 503, 503, 503);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit" });
  expect(worker.proxy.transfers).toHaveLength(3);
});

test("a publishing agent that hangs or crashes is resumed too", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const publisher = publisherRuns(
    { steps: [session("p"), CALL], end: hang },
    { steps: [{ kind: "await_steer" }], end: crash },
    { ...PUBLISH, steps: PUBLISH.steps.slice(1) },
  );
  const worker = await startWorker({ script: [jobRuns(WORK), publisher] });
  const { last } = await settled(await create(undefined, { idle_timeout: 1 }));
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("publishing", last.id).map(({ mode }) => mode)).toEqual(["start", "resume", "resume"]);
});

test("a restarted worker stops what is left of the agent, confirms its lease and resumes the session", async () => {
  const { run, startWorker, create, statusIs, executionOf, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), { kind: "spawn_detached" }], end: hang }, DONE)] });
  const job = await create();
  await statusIs(job, "running");
  await until("the detached process", () => (detachedPids(worker.stateDir).length > 0 ? true : null));
  const { id } = await executionOf(job);
  await worker.daemon.kill();
  const left = run.findProcesses().map(({ pid }) => pid);
  expect(left.length).toBeGreaterThanOrEqual(2);
  const renewal = Promise.withResolvers<null>();
  worker.proxy.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  await worker.daemon.restart();
  await until("the next renewal", () => (methodsOf(worker, 2).includes("lease_renew") ? true : null));
  // The control plane has not seen it yet.
  expect(run.findProcesses()).toEqual([]);
  renewal.resolve(null);
  expect(methodsOf(worker, 2).slice(0, 2)).toEqual(["worker_subscribe", "lease_renew"]);
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", id).map(({ mode }) => mode)).toEqual(["start", "resume"]);
});

test("a restarted worker stops what does not name its execution, also when the agent has ended too", async () => {
  const { run, startWorker, create, statusIs, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), { kind: "spawn_unmarked" }], end: hang }, DONE)] });
  defer(() => {
    for (const pid of detachedPids(worker.stateDir)) Bun.spawnSync(["kill", "-9", String(pid)], { stderr: "ignore" });
  });
  const job = await create();
  await statusIs(job, "running");
  const left = await until("the process", () => detachedPids(worker.stateDir)[0] ?? null);
  await worker.daemon.kill();
  const agent = only(
    run.findProcesses().filter(({ pid }) => readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0")[1] === SCRIPTED_AGENT),
  );
  process.kill(agent.pid, "SIGKILL");
  await until("the end of the agent", () => (existsSync(`/proc/${agent.pid}`) ? null : true));
  expect(existsSync(`/proc/${left}`)).toBe(true);

  const renewal = Promise.withResolvers<null>();
  worker.proxy.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  await worker.daemon.restart();
  await until("the next renewal", () => (methodsOf(worker, 2).includes("lease_renew") ? true : null));
  expect(existsSync(`/proc/${left}`)).toBe(false);
  expect(run.findProcesses()).toEqual([]);
  renewal.resolve(null);
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

/** An agent that lives, but takes nothing of a prompt that is larger than its pipe. */
async function startDeaf({ run, startWorker, create, executionOf }: Awaited<ReturnType<typeof startWorld>>, idle_timeout: number) {
  const agentBin = join(run.dir, "deaf-agent");
  await writeFile(agentBin, "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
  const worker = await startWorker({ agentBin, httpTimeoutMs: 10_000 });
  const job = await create(undefined, { idle_timeout, prompt: "x".repeat(4 * 1024 ** 2) });
  const { id } = await executionOf(job);
  await until("the agent", () => (run.findProcesses().some(({ executionId }) => executionId === id) ? true : null));
  return { worker, job, id };
}

test("an agent that never reads its prompt is found to hang", async () => {
  const world = await startWorld(defer);
  const { worker, job, id } = await startDeaf(world, 1);
  const { last } = await world.settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("agent session") });
  await expectCleaned(world.run, worker, id);
});

test("a cancel stops an agent that never reads its prompt", async () => {
  const world = await startWorld(defer);
  const { worker, job, id } = await startDeaf(world, 3600);
  await world.admin.call("job_cancel", { job_id: job });
  expect((await world.settled(job)).job.status).toBe("cancelled");
  await expectCleaned(world.run, worker, id);
});

test("an agent that cannot be started fails the job at once, and says why", async () => {
  const { run, startWorker, create, settled } = await startWorld(defer);
  await startWorker({ agentBin: join(run.dir, "no-agent") });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("ENOENT") });
});

test("a worker that is told to stop leaves no process, and goes on after a restart", async () => {
  const { run, startWorker, create, statusIs, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: hang }, DONE)] });
  const job = await create();
  await statusIs(job, "running");
  await worker.daemon.stop();
  expect(await worker.daemon.exited()).toEqual({ code: 0, signal: null });
  expect(run.findProcesses()).toEqual([]);
  await worker.daemon.restart();
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

test("an agent that reports an error because the worker stops is resumed after the restart", async () => {
  const { startWorker, create, statusIs, settled } = await startWorld(defer);
  const interrupted = { steps: [session()], end: { kind: "hang", error_on_sigterm: "Connection lost" } as const };
  const worker = await startWorker({ script: [jobRuns(interrupted, DONE)] });
  const job = await create();
  await statusIs(job, "running");
  await worker.daemon.stop();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed" });
  expect(worker.runsOf("job", last.id).map(({ mode }) => mode)).toEqual(["start", "resume"]);
});

test("a worker that is told to stop while it recovers a hung agent does not start it again", async () => {
  const { run, startWorker, create, executionOf, statusIs, settled } = await startWorld(defer, { leaseTtlSeconds: 5 });
  const stuck = { steps: [session(), CALL], end: { kind: "hang", ignores_abort: true } as const };
  const worker = await startWorker({ script: [jobRuns(stuck, DONE)] });
  const job = await create(undefined, { idle_timeout: 1 });
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  // After the call was found to hang, and before the agent is given up that does not follow `abort`.
  await Bun.sleep(1800);
  await worker.daemon.stop();
  expect(run.findProcesses()).toEqual([]);
  expect(worker.runsOf("job", id)).toHaveLength(1);
  await worker.daemon.restart();
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

test("a restarted worker reports a start that was not answered before it claims", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: hang }, DONE)] });
  worker.proxy.failNext("job_started", { kind: "hold_call", until: Promise.withResolvers<null>().promise });
  const job = await create();
  await worker.proxy.waitForCall("job_started");
  await worker.daemon.kill();
  await worker.daemon.restart();
  await until("the next claim", () => (methodsOf(worker, 2).includes("lease_acquire") ? true : null));
  expect(methodsOf(worker, 2).slice(0, 4)).toEqual(["worker_subscribe", "lease_renew", "job_started", "lease_acquire"]);
  expect((await settled(job)).last.result?.reason).toBe("completed");
  const keys = worker.proxy.callsOf("job_started").map(({ params }) => params.key);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
});

test("a restarted worker prepares nothing before its lease is confirmed", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer, { leaseTtlSeconds: 5 });
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker({ retryDelayMs: 500 });
  forge.failNext({ method: "forge_read_pr", reason: "transient_error" });
  const job = await create({ target_pr });
  await until("the preparation", () => (forge.calls.length > 0 ? true : null));
  await worker.daemon.kill();
  await worker.proxy.goOffline();
  // Whatever is done now with the repository fails.
  const repository = fileURLToPath(remote.url);
  await rename(repository, `${repository}.away`);
  await worker.daemon.restart({ isOffline: true });
  await Bun.sleep(1000);
  expect(forge.calls).toHaveLength(1);
  await rename(`${repository}.away`, repository);
  await worker.proxy.goOnline();
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

test("a restart counts as a resume, and needs a session", async () => {
  const { startWorker, create, settled, executionOf } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [], end: hang }, DONE)] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("the agent", () => (worker.runsOf("job", id).length > 0 ? true : null));
  await worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("agent session") });
  expect(worker.runsOf("job", id)).toHaveLength(1);
});

test("a preparation that was interrupted is repeated", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer, { leaseTtlSeconds: 5 });
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker({ retryDelayMs: 500 });
  for (let time = 0; time < 2; time += 1) forge.failNext({ method: "forge_read_pr", reason: "transient_error" });
  const job = await create({ target_pr });
  await until("the preparation", () => (forge.calls.length > 0 ? true : null));
  await worker.daemon.kill();
  await worker.daemon.restart();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", last.id)).toHaveLength(1);
});

test("a restarted worker resumes the publishing agent, and not the job agent", async () => {
  const { startWorker, create, settled, executionOf } = await startWorld(defer);
  const publisher = publisherRuns({ steps: [session("p")], end: hang }, { ...PUBLISH, steps: PUBLISH.steps.slice(1) });
  const worker = await startWorker({ script: [jobRuns(WORK), publisher] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("the publishing agent", () => (worker.runsOf("publishing", id).length > 0 ? true : null));
  // Its session is recorded a moment after its run.
  await Bun.sleep(300);
  await worker.daemon.kill();
  await worker.daemon.restart();
  expect((await settled(job)).last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", id)).toHaveLength(1);
  expect(worker.runsOf("publishing", id).map(({ mode, session_id }) => [mode, session_id])).toEqual([
    ["start", undefined],
    ["resume", "p"],
  ]);
});

// The control plane has accepted the checkpoint before the first restart, and not the result before the second.
const interruptions = [
  ["job_publishing", { kind: "lose_response" }],
  ["job_finished", { kind: "hold_call", until: Promise.withResolvers<null>().promise }],
] as const satisfies readonly (readonly [string, CallFault])[];

test.each(interruptions)("a restart before the answer to %s completes the publication once", async (method, fault) => {
  const { remote, base, forge, startWorker, create, statusIs, settled } = await startWorld(defer);
  const worker = await startWorker();
  worker.proxy.failNext(method, fault);
  const job = await create();
  await worker.proxy.waitForCall(method, { timeoutMs: 15_000 });
  await statusIs(job, "publishing");
  await worker.daemon.kill();
  await worker.daemon.restart();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  await until("the next claim", () => (methodsOf(worker, 2).includes("lease_acquire") ? true : null));
  expect(methodsOf(worker, 2).slice(0, 4)).toEqual(["worker_subscribe", "lease_renew", method, "lease_acquire"]);
  if (!last.branch) throw new Error("expected a branch");
  expect((await remote.commits(last.branch)).filter(({ id }) => id !== base)).toHaveLength(1);
  expect(forge.calls.map((call) => call.method)).toEqual(["forge_create_pr"]);
  const keys = worker.proxy.callsOf(method).map(({ params }) => params.key);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
  expect(worker.runsOf("job", last.id)).toHaveLength(1);
  expect(worker.runsOf("publishing", last.id)).toHaveLength(1);
  expect(worker.proxy.transfers).toMatchObject([{ operation: "PUT", status: 200 }]);
  expect((await checkpointOf(worker, last.id)).bundle.kind).toBe("present");
});

test("a restart after the pull request was created finds it again", async () => {
  const { forge, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ retryDelayMs: 1000 });
  // The forge has created it, but its answer is not accepted, and the worker ends before it asks again.
  forge.alterNext("forge_create_pr", { draft: true });
  const job = await create();
  await until("the pull request", () => (forge.calls.length > 0 ? true : null));
  await worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(forge.calls.map((call) => call.method)).toEqual(["forge_create_pr", "forge_create_pr", "forge_find_pr"]);
});

test("a question is recorded once, also over a restart", async () => {
  const { admin, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  worker.proxy.failNext("job_finished", { kind: "drop_connection" });
  const job = await create();
  await settled(job);
  await worker.daemon.kill();
  const before = worker.proxy.calls.at(-1)?.connection ?? 0;
  await worker.daemon.restart();
  await until("the next claim", () => (worker.proxy.callsOf("lease_acquire").some(({ connection }) => connection > before) ? true : null));
  expect((await admin.call("question_list", {})).items).toHaveLength(1);
  expect(worker.runsOf("job", (await settled(job)).last.id)).toHaveLength(1);
});

test("several jobs of one repository run side by side", async () => {
  const { remote, startWorker, create, settled } = await startWorld(defer);
  const jobs = [await create(), await create(), await create(), await create()];
  await startWorker({ workspaceDriver: "jj", script: SCRIPT });
  for (const job of jobs) expect((await settled(job)).last.result).toMatchObject({ reason: "completed" });
  expect(await remote.branches()).toHaveLength(5);
});
