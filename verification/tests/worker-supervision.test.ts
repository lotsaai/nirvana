import { expect, test } from "bun:test";
import { branchName, encodeDef, toolInput } from "@nirvana/wire";
import type { AgentEvent } from "@nirvana/wire";
import type { CallFault } from "../src/link.ts";
import { only } from "../src/plane.ts";
import {
  MAIN,
  PUBLISH,
  WORK,
  asks,
  crash,
  done,
  emit,
  fails,
  hang,
  jobRuns,
  publisherRuns,
  say,
  session,
  type AgentRun,
  type AgentStep,
} from "../src/script.ts";
import { checkpointOf, eventsOf, methodsOf, useWorlds, textOf, gate } from "../src/world.ts";

const startWorld = useWorlds();
const CALL: AgentStep = emit({ type: "tool_call", call_id: "call-7", name: "bash", input: toolInput('{"command":"make"}') });
const DONE: AgentRun = { steps: [], end: done() };
const CRASH: AgentRun = { steps: [], end: crash };

test("the agent is told all that the job says, and nothing else", async () => {
  const { startWorker, create, settled } = await startWorld();
  const usage = (input_tokens: number) => emit({ type: "usage", input_tokens, output_tokens: 2, cost_usd: 0.5 });
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), usage(3), usage(4)], end: done() })] });
  const { last } = await settled(await create(undefined, { prompt: "Fix it", model: "opus", thinking_effort: "high" }));
  expect(worker.machine.jobRunsOf(last.id)).toStrictEqual([
    { role: "job", execution: last.id, agent: "claude", prompt: "Fix it", model: "opus", thinkingEffort: "high" },
  ]);
  expect(last.result?.usage).toEqual({ input_tokens: 7, output_tokens: 4, cost_usd: 1 });
});

test("a crashed agent is resumed in its session, and the whole transcript is stored", async () => {
  const { startWorker, create, settled } = await startWorld();
  const runs = [{ steps: [session(), say("One")], end: crash }, { steps: [say("Two")], end: crash }, DONE];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "completed", agent_session_id: "session-1" });
  const request = { role: "job", execution: last.id, agent: "claude", prompt: "Do it" } as const;
  const resumed = { ...request, session: "session-1" };
  expect(worker.machine.jobRunsOf(last.id)).toStrictEqual([request, resumed, resumed]);
  expect(eventsOf(await checkpointOf(worker, last.id))).toEqual(["status", "message", "message", "result"]);
  expect(worker.network.callsOf("job_started")).toHaveLength(1);
});

test("a hung tool call is stopped, and the resumed agent is told which one it was", async () => {
  const { startWorker, time, statusIs, create, settled } = await startWorld();
  const running = emit({ type: "status", status: "tool_running", call_id: "call-7", seconds: 1 });
  const updates = [gate(), gate(), gate()];
  const progress = updates.flatMap(({ promise }): AgentStep[] => [{ kind: "wait", until: promise }, running]);
  const runs = [
    { steps: [session(), CALL, ...progress], end: hang },
    { steps: [{ kind: "await_steer" } as const, say("I see")], end: done() },
  ];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const job = await create(undefined, { idle_timeout: 1 });
  await statusIs(job, "running");
  for (const update of updates) {
    await time.advance(300);
    update.resolve(null);
  }
  await time.advance(99);
  expect(worker.machine.countOf("environment.abort")).toBe(0);
  await time.advance(1);
  expect(worker.machine.countOf("environment.abort")).toBe(1);
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  const steer = only(worker.machine.steersOf(last.id));
  expect(steer).toContain("bash");
  expect(steer).toContain("call-7");
  // It ended by abort, and not by a signal.
  expect(eventsOf(await checkpointOf(worker, last.id))).toEqual(["status", "tool_call", "result", "message", "result"]);
});

test("an agent that hangs without a tool call is resumed without a word", async () => {
  const { startWorker, create, settled } = await startWorld();
  const result = emit({ type: "tool_result", call_id: "call-7", output: "ok" });
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), CALL, result], end: hang }, DONE)] });
  const { last } = await settled(await create(undefined, { idle_timeout: 1 }));
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(2);
  expect(worker.machine.steersOf(last.id)).toEqual([]);
});

test("a hung agent is recovered offline, and a crashed one waits for the lease", async () => {
  const { startWorker, create, statusIs, executionOf, settled, until } = await startWorld({ leaseTtlSeconds: 30 });
  const runs = [{ steps: [session(), CALL], end: hang }, { steps: [{ kind: "await_steer" } as const], end: crash }, DONE];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const job = await create(undefined, { idle_timeout: 1 });
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  worker.network.goOffline();
  await until("the resumed run", () => (worker.machine.steersOf(id).length > 0 ? true : null));
  const { attempts } = worker.network;
  await until("two more attempts to connect", () => (worker.network.attempts >= attempts + 2 ? true : null));
  expect(worker.machine.jobRunsOf(id)).toHaveLength(2);
  worker.network.goOnline();
  expect((await settled(job)).last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(id)).toHaveLength(3);
});

test("five resumes in a row are allowed, and a sixth is not", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ ...CRASH, steps: [session()] }, CRASH, CRASH, CRASH, CRASH, CRASH, DONE)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", agent_session_id: "session-1", summary: expect.stringContaining("5 resumes") });
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(6);
  // The agent has reported no outcome, so the checkpoint has none.
  expect(await checkpointOf(worker, last.id)).toMatchObject({ bundle: { kind: "absent" }, result: null });
});

test("progress starts the count of resumes again", async () => {
  const { startWorker, create, settled } = await startWorld();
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
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(11);
});

test("the result of a tool starts the count of resumes again", async () => {
  const { startWorker, create, settled } = await startWorld();
  const result = emit({ type: "tool_result", call_id: "call-7", output: "ok" });
  const runs = [{ ...CRASH, steps: [session()] }, CRASH, CRASH, CRASH, CRASH, { ...CRASH, steps: [result] }, CRASH, DONE];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(8);
});

test("an agent that is silent but writes to its session is not hung", async () => {
  const { startWorker, create, statusIs, settled, reach, now } = await startWorld();
  const written = [gate(), gate(), gate()];
  const steps = written.flatMap(({ promise }): AgentStep[] => [{ kind: "wait", until: promise }, { kind: "write_session" }]);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), ...steps], end: done() })] });
  const idle_timeout = 1;
  const job = await create(undefined, { idle_timeout });
  await statusIs(job, "running");
  for (const { resolve } of written) {
    // The last instant before it would be hung.
    await reach(now() + idle_timeout * 1000 - 1);
    resolve(null);
  }
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
});

test("the output of a tool call shows that it does not hang", async () => {
  const { startWorker, create, statusIs, settled, reach, now } = await startWorld();
  const output = emit({ type: "status", status: "tool_output", call_id: "call-7" });
  const printed = [gate(), gate(), gate()];
  const steps = printed.flatMap(({ promise }): AgentStep[] => [{ kind: "wait", until: promise }, output]);
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), CALL, ...steps], end: done() })] });
  const idle_timeout = 1;
  const job = await create(undefined, { idle_timeout });
  await statusIs(job, "running");
  for (const { resolve } of printed) {
    // The last instant before the call would be hung.
    await reach(now() + idle_timeout * 1000 - 1);
    resolve(null);
  }
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
});

test("an agent that has not saved its session fails the job, and no empty transcript is stored", async () => {
  const { remote, startWorker, create, settled } = await startWorld();
  const unsaved = { ...WORK, steps: [session("session-1", false), ...WORK.steps.slice(1)] };
  const worker = await startWorker({ script: [jobRuns(unsaved), publisherRuns(PUBLISH)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("session") });
  expect(worker.machine.transfers).toEqual([]);
  expect(remote.branches()).toEqual([MAIN]);
});

test("an agent that ends without a session fails the job", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns(CRASH, DONE)] });
  const { last } = await settled(await create());
  expect(last).toMatchObject({ agent: null, workspace: null, result: { reason: "failed", agent: "claude", agent_session_id: null } });
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  expect(worker.machine.transfers).toEqual([]);
});

test("an error of the harness fails the job at once, and only the transcript is stored, as it is", async () => {
  const { startWorker, create, settled, base } = await startWorld();
  const usage = emit({ type: "usage", input_tokens: 3, output_tokens: 2 });
  const worker = await startWorker({ script: [jobRuns({ steps: [session(), say("On it"), usage], end: fails("Out of credit") }, DONE)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit", usage: { input_tokens: 3, output_tokens: 2 } });
  expect(last.result).not.toHaveProperty("question");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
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
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session("session-1", false)], end: fails("Out of credit") })] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit", agent_session_id: "session-1" });
  expect(worker.machine.transfers).toEqual([]);
});

test("a transcript is stored also when the agent failed before it reported its session", async () => {
  const { startWorker, create, settled } = await startWorld();
  const early: AgentStep = { kind: "write_session_file", path: "early", content: "raw \u0001 text" };
  const worker = await startWorker({ script: [jobRuns({ steps: [early], end: fails("Out of credit") })] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit", agent_session_id: null });
  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ bundle: { kind: "absent" }, result: null });
  expect([...stored.transcript].map(([path, bytes]) => [path, textOf(bytes)])).toEqual([["early", "raw \u0001 text"]]);
});

test("a model that the harness does not know is named with the harness", async () => {
  const { startWorker, create, settled } = await startWorld();
  await startWorker({ script: [jobRuns({ steps: [], end: fails("unknown model") })] });
  const { last } = await settled(await create(undefined, { model: "gpt-0" }));
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringMatching(/claude.*gpt-0.*unknown model/u) });
});

test("a transcript that cannot be stored leaves a failed job failed", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: fails("Out of credit") })] });
  worker.machine.failTransfers("PUT", 503, 503, 503);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit" });
  expect(worker.machine.transfers).toHaveLength(3);
});

test("a publishing agent that hangs or crashes is resumed too", async () => {
  const { startWorker, create, settled } = await startWorld();
  const publisher = publisherRuns(
    { steps: [session("p"), CALL], end: hang },
    { steps: [{ kind: "await_steer" }], end: crash },
    { ...PUBLISH, steps: PUBLISH.steps.slice(1) },
  );
  const worker = await startWorker({ script: [jobRuns(WORK), publisher] });
  const { last } = await settled(await create(undefined, { idle_timeout: 1 }));
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.publishingRunsOf(last.id).map(({ session: resumed }) => resumed)).toEqual([undefined, "p", "p"]);
});

test("a killed worker confirms its lease after a restart, and resumes the session of its record", async () => {
  const { startWorker, create, statusIs, executionOf, settled, until } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: hang }, DONE)] });
  const job = await create();
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  expect(only(worker.network.callsOf("job_started")).refusal).toBeNull();
  worker.daemon.kill();
  // The agent is still at work until restart.
  expect(worker.machine.alive()).toEqual([id]);
  const renewal = gate();
  worker.network.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  await worker.daemon.restart();
  await until("the next renewal", () => (methodsOf(worker, 2).includes("lease_renew") ? true : null));
  // Nothing goes on before the lease is confirmed, and the old agent does not either.
  expect(worker.machine.alive()).toEqual([]);
  expect(worker.machine.jobRunsOf(id)).toHaveLength(1);
  renewal.resolve(null);
  expect(methodsOf(worker, 2).slice(0, 2)).toEqual(["worker_subscribe", "lease_renew"]);
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(id).map(({ session: resumed }) => resumed)).toEqual([undefined, "session-1"]);
});

test("an agent that never says anything is found to hang, and has no session to go on with", async () => {
  const { startWorker, create, settled, executionOf, now, expectGone } = await startWorld();
  await startWorker({ script: [jobRuns({ steps: [], end: hang })] });
  const job = await create(undefined, { idle_timeout: 7 });
  const { id } = await executionOf(job);
  const since = now();
  const { last } = await settled(job);
  expect(now() - since).toBeGreaterThanOrEqual(7000);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("agent session") });
  await expectGone(id);
});

test("a cancel stops an agent that has not said anything yet", async () => {
  const { admin, startWorker, create, settled, executionOf, until, expectGone } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [], end: hang })] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("the agent", () => (worker.machine.alive().includes(id) ? true : null));
  await admin.call("job_cancel", { job_id: job });
  expect((await settled(job)).job.status).toBe("cancelled");
  await expectGone(id);
});

test("an agent that cannot be started fails the job at once, and says why", async () => {
  const { startWorker, create, settled } = await startWorld();
  const error = new Error("no-agent is not a program");
  const worker = await startWorker({ faults: ({ machine }) => machine.failNext("environment.reserve", { error }) });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("no-agent is not a program") });
  expect(worker.machine.countOf("environment.begin")).toBe(0);
});

test("a worker that is told to stop leaves no process, and goes on after a restart", async () => {
  const { startWorker, create, statusIs, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: hang }, DONE)] });
  const job = await create();
  await statusIs(job, "running");
  await worker.daemon.stop();
  expect(worker.machine.alive()).toEqual([]);
  await worker.daemon.restart();
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

test("an agent that reports an error because the worker stops is resumed after the restart", async () => {
  const { startWorker, create, statusIs, settled } = await startWorld();
  const interrupted = { steps: [session()], end: { kind: "hang", error_on_stop: "Connection lost" } as const };
  const worker = await startWorker({ script: [jobRuns(interrupted, DONE)] });
  const job = await create();
  await statusIs(job, "running");
  await worker.daemon.stop();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed" });
  expect(worker.machine.jobRunsOf(last.id).map(({ session: resumed }) => resumed)).toEqual([undefined, "session-1"]);
});

test("a worker that is told to stop while it recovers a hung agent does not start it again", async () => {
  const { startWorker, create, executionOf, statusIs, settled, until } = await startWorld({ leaseTtlSeconds: 5 });
  const stuck = { steps: [session(), CALL], end: { kind: "hang", ignores_abort: true } as const };
  const worker = await startWorker({ script: [jobRuns(stuck, DONE)] });
  const job = await create(undefined, { idle_timeout: 1 });
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  // After the call was found to hang, and before the agent is given up that does not follow `abort`.
  await until("the abort", () => (worker.machine.countOf("environment.abort") === 1 ? true : null));
  expect(worker.machine.alive()).toEqual([id]);
  await worker.daemon.stop();
  expect(worker.machine.alive()).toEqual([]);
  expect(worker.machine.jobRunsOf(id)).toHaveLength(1);
  await worker.daemon.restart();
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

test("a restarted worker reports a start that was not answered before it claims", async () => {
  const { startWorker, create, settled, until, callOf } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: hang }, DONE)] });
  worker.network.failNext("job_started", { kind: "hold_call", until: Promise.withResolvers<null>().promise });
  const job = await create();
  await callOf(worker, "job_started");
  worker.daemon.kill();
  await worker.daemon.restart();
  await until("the next claim", () => (methodsOf(worker, 2).includes("lease_acquire") ? true : null));
  expect(methodsOf(worker, 2).slice(0, 4)).toEqual(["worker_subscribe", "lease_renew", "job_started", "lease_acquire"]);
  expect((await settled(job)).last.result?.reason).toBe("completed");
  const keys = worker.network.callsOf("job_started").map(({ params }) => params.key);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
});

test("a save that is slow does not put back what a later one has replaced", async () => {
  const { startWorker, create, settled, until, callOf, time } = await startWorld({ leaseTtlSeconds: 30 });
  const usage = emit({ type: "usage", input_tokens: 1, output_tokens: 1 });
  const [answer, slow, spent] = [gate(), gate(), gate()];
  const steps: AgentStep[] = [session(), { kind: "wait", until: spent.promise }, usage];
  const worker = await startWorker({ httpTimeoutMs: 5000, script: [jobRuns({ steps, end: hang }, DONE)] });
  worker.network.failNext("job_started", { kind: "hold_response", until: answer.promise });
  const job = await create();
  await callOf(worker, "job_started");
  const saves = worker.machine.countOf("journal.save");
  worker.machine.failNext("journal.save", { until: slow.promise });
  spent.resolve(null);
  await until("the save of the usage", () => (worker.machine.countOf("journal.save") > saves ? true : null));
  // The start is answered while that save is under way.
  answer.resolve(null);
  await time.settle();
  slow.resolve(null);
  await time.settle();
  worker.daemon.kill();
  await worker.daemon.restart();
  expect((await settled(job)).last.result).toMatchObject({ reason: "completed", usage: { input_tokens: 1, output_tokens: 1 } });
  expect(worker.network.callsOf("job_started")).toHaveLength(1);
});

test("a worker that is killed during a save goes on from the last one that was completed", async () => {
  const { startWorker, create, settled, executionOf, until, statusIs } = await startWorld();
  const finish = gate();
  const steps: AgentStep[] = [session(), { kind: "wait", until: finish.promise }];
  const worker = await startWorker({ script: [jobRuns({ steps, end: done("Not recorded") }, { steps: [], end: done("Recorded") })] });
  const job = await create();
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  expect(only(worker.network.callsOf("job_started")).refusal).toBeNull();
  const saves = worker.machine.countOf("journal.save");
  worker.machine.failNext("journal.save", { until: gate().promise });
  finish.resolve(null);
  await until("the save of the outcome", () => (worker.machine.countOf("journal.save") > saves ? true : null));
  worker.daemon.kill();
  await worker.daemon.restart();
  expect((await settled(job)).last.result).toMatchObject({ reason: "completed", summary: "Recorded" });
  expect(worker.machine.jobRunsOf(id).map(({ session: resumed }) => resumed)).toEqual([undefined, "session-1"]);
});

test("a restarted worker prepares nothing before its lease is confirmed", async () => {
  const { remote, forge, startWorker, create, settled, until } = await startWorld({ leaseTtlSeconds: 5 });
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker({ retryDelayMs: 500 });
  forge.failNext({ method: "forge_read_pr", reason: "transient_error" });
  const job = await create({ target_pr });
  await until("the preparation", () => (forge.calls.length > 0 ? true : null));
  worker.daemon.kill();
  worker.network.goOffline();
  // Whatever is done now with the repository fails.
  remote.isGone = true;
  await worker.daemon.restart({ isOffline: true });
  const { attempts } = worker.network;
  await until("two more attempts to connect", () => (worker.network.attempts >= attempts + 2 ? true : null));
  const expectIdle = () => {
    expect(forge.calls).toHaveLength(1);
    expect(worker.machine.effects.filter(({ name }) => name.startsWith("repository.") || name.startsWith("environment."))).toEqual([]);
  };
  expectIdle();
  remote.isGone = false;
  const confirmation = gate();
  worker.network.failNext("lease_renew", { kind: "hold_response", until: confirmation.promise });
  worker.network.goOnline();
  await until("the renewal", () => (methodsOf(worker, 2).includes("lease_renew") ? true : null));
  // It is connected, and does not know yet that it has the lease.
  expectIdle();
  confirmation.resolve(null);
  expect((await settled(job)).last.result?.reason).toBe("completed");
});

test("a restart counts as a resume, and needs a session", async () => {
  const { startWorker, create, settled, executionOf, until } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [], end: hang }, DONE)] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("the agent", () => (worker.machine.jobRunsOf(id).length > 0 ? true : null));
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("agent session") });
  expect(worker.machine.jobRunsOf(id)).toHaveLength(1);
});

test("a preparation that was interrupted is repeated", async () => {
  const { remote, forge, startWorker, create, settled, until } = await startWorld({ leaseTtlSeconds: 5 });
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker({ retryDelayMs: 500 });
  for (let time = 0; time < 2; time += 1) forge.failNext({ method: "forge_read_pr", reason: "transient_error" });
  const job = await create({ target_pr });
  await until("the preparation", () => (forge.calls.length > 0 ? true : null));
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
});

test("a restarted worker resumes the publishing agent, and not the job agent", async () => {
  const { startWorker, create, settled, executionOf, until } = await startWorld();
  const publisher = publisherRuns({ steps: [session("p")], end: hang }, { ...PUBLISH, steps: PUBLISH.steps.slice(1) });
  const worker = await startWorker({ script: [jobRuns(WORK), publisher] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("publishing agent running", () => (worker.machine.publishingRunsOf(id).length === 1 ? true : null));
  worker.daemon.kill();
  await worker.daemon.restart();
  expect((await settled(job)).last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(id)).toHaveLength(1);
  expect(worker.machine.publishingRunsOf(id).map(({ session: resumed }) => resumed)).toEqual([undefined, "p"]);
});

test("a failed workspace removal retries cleanup without discarding or repeating the saved result", async () => {
  const { startWorker, create, settled, forge, expectGone } = await startWorld();
  const worker = await startWorker();
  worker.machine.failNext("environment.destroy", { error: new Error("workspace busy") });
  const { last, executions } = await settled(await create());
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  const saved = worker.machine.events.findLast((event) => event.kind === "saved");
  if (saved?.kind !== "saved" || !saved.record.settlement) throw new Error("no saved settlement");
  expect(only(worker.network.callsOf("job_finished")).params).toEqual(saved.record.settlement);
  expect(worker.machine.countOf("environment.destroy")).toBe(2);
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr"]);
  await expectGone(last.id);
});

test("a failed cleanup on restart does not block renewals or another execution's finish", async () => {
  const { startWorker, create, until, time, settled, expectGone } = await startWorld();
  const first = await create();
  const second = await create();
  const worker = await startWorker({
    retryDelayMs: 1500,
    faults: ({ machine }) => {
      machine.failNext("environment.destroy", { until: gate().promise });
      machine.failNext("environment.destroy", { until: gate().promise });
    },
  });
  await until("both saved reports", () => (worker.machine.countOf("environment.destroy") === 2 ? true : null));
  worker.daemon.kill();
  worker.machine.failNext("environment.destroy", { error: new Error("workspace busy") });
  await worker.daemon.restart();
  await time.advance(1000);
  const renewals = worker.network.callsOf("lease_renew").filter((call) => call.connection === 2);
  expect(renewals[0]?.params.lease_ids).toHaveLength(2);
  const finished = only(worker.network.callsOf("job_finished")).params;
  const pending = only(renewals[0]?.params.lease_ids.filter((id) => id !== finished.lease_id) ?? []);
  expect(renewals[1]?.params.lease_ids).toEqual([pending]);
  expect(methodsOf(worker, 2)).not.toContain("lease_acquire");
  const a = await settled(first);
  const b = await settled(second);
  expect([a.last.result?.reason, b.last.result?.reason]).toEqual(["completed", "completed"]);
  expect(worker.network.callsOf("job_finished").map(({ params }) => params.lease_id)).toEqual([finished.lease_id, pending]);
  await expectGone(a.last.id, b.last.id);
});

test("shutdown interrupts cleanup backoff and leaves the report for the next daemon", async () => {
  const { startWorker, create, settled, until, expectGone } = await startWorld();
  const worker = await startWorker({ retryDelayMs: 1000 });
  worker.machine.failNext("environment.destroy", { error: new Error("workspace busy") });
  const job = await create();
  await until("cleanup failure", () => (worker.machine.countOf("environment.destroy") ? true : null));
  await worker.daemon.stop();
  expect(worker.network.callsOf("job_finished")).toEqual([]);
  expect(worker.machine.countOf("journal.remove")).toBe(0);
  await worker.daemon.restart();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  expect(methodsOf(worker, 2).slice(0, 3)).toEqual(["worker_subscribe", "lease_renew", "job_finished"]);
  await expectGone(last.id);
});

test("a crash at workspace removal replays the saved settlement without repeating publication", async () => {
  const { forge, startWorker, create, settled, until, expectGone } = await startWorld();
  const worker = await startWorker();
  worker.machine.failNext("environment.destroy", { until: gate().promise });
  const job = await create();
  await until("workspace removal", () => (worker.machine.countOf("environment.destroy") ? true : null));
  expect(worker.network.callsOf("job_finished")).toEqual([]);
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(1);
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr"]);
  expect(worker.network.callsOf("job_finished")).toHaveLength(1);
  await expectGone(last.id);
});

// The control plane has accepted the checkpoint before the first restart, and not the result before the second.
const interruptions = [
  ["job_publishing", { kind: "lose_response" }],
  ["job_finished", { kind: "hold_call", until: Promise.withResolvers<null>().promise }],
] as const satisfies readonly (readonly [string, CallFault])[];

test.each(interruptions)("a restart before the answer to %s completes the publication once", async (method, fault) => {
  const { remote, base, forge, startWorker, create, statusIs, settled, until, callOf } = await startWorld();
  const worker = await startWorker();
  worker.network.failNext(method, fault);
  const job = await create();
  await callOf(worker, method);
  await statusIs(job, "publishing");
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  await until("the next claim", () => (methodsOf(worker, 2).includes("lease_acquire") ? true : null));
  expect(methodsOf(worker, 2).slice(0, 4)).toEqual(["worker_subscribe", "lease_renew", method, "lease_acquire"]);
  if (!last.branch) throw new Error("expected a branch");
  expect(remote.history(last.branch).filter(({ id }) => id !== base)).toHaveLength(1);
  expect(forge.calls.map((call) => call.method)).toEqual(["forge_create_pr"]);
  const keys = worker.network.callsOf(method).map(({ params }) => params.key);
  expect(keys).toHaveLength(2);
  expect(new Set(keys).size).toBe(1);
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(1);
  expect(worker.machine.transfers).toMatchObject([{ operation: "PUT", status: 200 }]);
  expect((await checkpointOf(worker, last.id)).bundle.kind).toBe("present");
});

test("a restart after the pull request was created finds it again", async () => {
  const { forge, startWorker, create, settled, until } = await startWorld();
  const worker = await startWorker({ retryDelayMs: 1000 });
  // The forge has created it, but its answer is not accepted, and the worker ends before it asks again.
  forge.alterNext("forge_create_pr", { draft: true });
  const job = await create();
  await until("the pull request", () => (forge.calls.length > 0 ? true : null));
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(forge.calls.map((call) => call.method)).toEqual(["forge_create_pr", "forge_create_pr", "forge_find_pr"]);
});

test("a question is recorded once, also over a restart", async () => {
  const { admin, startWorker, create, settled, until } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  worker.network.failNext("job_finished", { kind: "drop_connection" });
  const job = await create();
  await settled(job);
  worker.daemon.kill();
  const before = worker.network.calls.at(-1)?.connection ?? 0;
  await worker.daemon.restart();
  await until("the next claim", () =>
    worker.network.callsOf("lease_acquire").some(({ connection }) => connection > before) ? true : null,
  );
  expect((await admin.call("question_list", {})).items).toHaveLength(1);
  expect(worker.machine.jobRunsOf((await settled(job)).last.id)).toHaveLength(1);
});

test("several jobs of one repository run side by side", async () => {
  const { remote, startWorker, create, settled, until } = await startWorld();
  const jobs = [await create(), await create(), await create(), await create()];
  const together = gate();
  const work = { ...WORK, steps: [...WORK.steps, { kind: "wait", until: together.promise } as const] };
  const worker = await startWorker({ script: [jobRuns(work), publisherRuns(PUBLISH)] });
  await until("four agents at work", () => (new Set(worker.machine.alive()).size === 4 ? true : null));
  together.resolve(null);
  for (const job of jobs) expect((await settled(job)).last.result).toMatchObject({ reason: "completed" });
  expect(remote.branches()).toHaveLength(5);
});

test("non-JSON stdout is a terminal contract failure, not a crash to resume", async () => {
  const { startWorker, create, settled, expectGone } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ steps: [session()], end: { kind: "babble" } }, DONE)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("contract") });
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  expect(worker.network.callsOf("job_publishing")).toEqual([]);
  await expectGone(last.id);
});
