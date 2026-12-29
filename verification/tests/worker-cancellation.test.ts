import { expect, test } from "bun:test";
import { branchName } from "@nirvana/wire";
import { MAIN, PUBLISH, WORK, crash, done, hang, jobRuns, publisherRuns, say, session, writes } from "../src/script.ts";
import { branchIn, gate, checkpointOf, eventsOf, useWorlds } from "../src/world.ts";

const startWorld = useWorlds();
const HANGING = [jobRuns({ steps: [session(), say("Working"), writes("w.txt", "w")], end: hang })];

test("a cancel stops the agent, keeps the transcript and drops the work", async () => {
  const { admin, remote, startWorker, create, statusIs, settled, expectGone, now } = await startWorld({ leaseTtlSeconds: 30 });
  const worker = await startWorker({ script: HANGING });
  const id = await create();
  await statusIs(id, "running");
  const renewals = worker.network.callsOf("lease_renew").length;
  const cancelledAt = now();
  await admin.call("job_cancel", { job_id: id });
  const { job, last } = await settled(id);
  expect(job.status).toBe("cancelled");
  expect(last.result).toMatchObject({ reason: "cancelled", agent: "claude", agent_session_id: "session-1" });
  // The notification leads to a renewal long before the next one is due, which is 10 s after the claim.
  expect(now() - cancelledAt).toBeLessThan(5000);
  expect(worker.network.callsOf("lease_renew").length).toBeGreaterThan(renewals);
  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ bundle: { kind: "absent" }, result: null });
  expect(eventsOf(stored)).toContain("message");
  expect(worker.network.callsOf("job_publishing")).toEqual([]);
  expect(remote.branches()).toEqual([MAIN]);
  await expectGone(last.id);
});

test("one renewal for every lease tells which job is cancelled, and the other goes on", async () => {
  const { admin, startWorker, create, statusIs, settled, get } = await startWorld({ leaseTtlSeconds: 30 });
  const worker = await startWorker({ script: HANGING });
  const [one, other] = [await create(), await create()];
  for (const id of [one, other]) await statusIs(id, "running");
  await admin.call("job_cancel", { job_id: one });
  expect((await settled(one)).job.status).toBe("cancelled");
  expect(worker.network.callsOf("lease_renew").some(({ params }) => params.lease_ids.length === 2)).toBe(true);
  expect((await get(other)).job.status).toBe("running");
  await admin.call("job_cancel", { job_id: other });
  await settled(other);
});

test("a cancelled job stays cancelled when its transcript cannot be stored", async () => {
  const { admin, startWorker, create, statusIs, settled } = await startWorld();
  const worker = await startWorker({ script: HANGING });
  worker.machine.failTransfers("PUT", 503, 503, 503);
  const id = await create();
  await statusIs(id, "running");
  await admin.call("job_cancel", { job_id: id });
  expect((await settled(id)).job.status).toBe("cancelled");
  expect(worker.machine.transfers.map(({ status }) => status)).toEqual([503, 503, 503]);
});

test("a cancel during the preparation starts no agent", async () => {
  const { admin, remote, forge, startWorker, create, settled, until } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker({ retryDelayMs: 300 });
  for (let time = 0; time < 2; time += 1) forge.failNext({ method: "forge_read_pr", reason: "transient_error" });
  const id = await create({ target_pr });
  await until("the preparation", () => (forge.calls.length > 0 ? true : null));
  await admin.call("job_cancel", { job_id: id });
  const { job, last } = await settled(id);
  expect(job.status).toBe("cancelled");
  expect(last.result).toMatchObject({ reason: "cancelled", agent: "claude", agent_session_id: null });
  expect(worker.machine.jobRunsOf(last.id)).toEqual([]);
  expect(worker.machine.transfers).toEqual([]);
});

test("the answer to job_started tells of a cancel whose notification was missed", async () => {
  const { admin, startWorker, create, settled, statusIs, callOf, now } = await startWorld({ leaseTtlSeconds: 30 });
  const worker = await startWorker({ script: HANGING, httpTimeoutMs: 5000 });
  const started = Promise.withResolvers<null>();
  const renewed = Promise.withResolvers<null>();
  worker.network.failNext("job_started", { kind: "hold_call", until: started.promise });
  const id = await create();
  await callOf(worker, "job_started");
  worker.network.failNext("lease_renew", { kind: "hold_response", until: renewed.promise });
  await admin.call("job_cancel", { job_id: id });
  await statusIs(id, "cancelling");
  const startedAt = now();
  started.resolve(null);
  const { job, last } = await settled(id);
  // The renewal that the notification has caused is asked again only after its timeout.
  expect(now() - startedAt).toBeLessThan(5000);
  renewed.resolve(null);
  expect(job.status).toBe("cancelled");
  expect(last.agent_session_id).toBe("session-1");
});

test("a cancel after the agent has ended changes nothing", async () => {
  const { admin, forge, startWorker, create, settled, executionOf, until } = await startWorld();
  const publisher = publisherRuns({ steps: [session("p")], end: hang }, { ...PUBLISH, steps: PUBLISH.steps.slice(1) });
  const worker = await startWorker({ script: [jobRuns(WORK), publisher] });
  const id = await create(undefined, { idle_timeout: 1 });
  const { id: execution } = await executionOf(id);
  await until("the publishing agent", () => (worker.machine.publishingRunsOf(execution).length > 0 ? true : null));
  expect((await admin.call("job_cancel", { job_id: id })).status).toBe("cancelling");
  const { job, last } = await settled(id);
  expect(job.status).toBe("completed");
  expect(last.pr).not.toBeNull();
  expect(forge.calls).toHaveLength(1);
});

test("a cancel that arrives while a crashed agent waits is honoured", async () => {
  const { admin, startWorker, create, statusIs, executionOf, settled, until } = await startWorld({ leaseTtlSeconds: 30 });
  const runs = [
    { steps: [session(), say("One")], end: hang },
    { steps: [], end: crash },
    { steps: [], end: done() },
  ];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const id = await create(undefined, { idle_timeout: 1 });
  await statusIs(id, "running");
  const { id: execution } = await executionOf(id);
  worker.network.goOffline();
  await until("the crash", () => (worker.machine.jobRunsOf(execution).length === 2 ? true : null));
  await admin.call("job_cancel", { job_id: id });
  const { attempts } = worker.network;
  await until("two more attempts to connect", () => (worker.network.attempts >= attempts + 2 ? true : null));
  worker.network.goOnline();
  expect((await settled(id)).job.status).toBe("cancelled");
  expect(worker.machine.jobRunsOf(execution)).toHaveLength(2);
});

test.each(["cancel", "stale_lease"] as const)("a completed outcome arrives during a %s stop", async (cause) => {
  const { startWorker, create, statusIs, executionOf, admin, expireLease, until, settled, expectGone, remote, forge } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const finish = gate();
  const stop = gate();
  const first = await startWorker({
    script: [
      jobRuns({ steps: [session(), writes("local.txt", "outcome"), { kind: "wait", until: finish.promise }], end: done() }),
      publisherRuns(PUBLISH),
    ],
  });
  const job = await create();
  await statusIs(job, "running");
  const work = await executionOf(job);
  first.machine.failNext("environment.stop", { until: stop.promise });
  if (cause === "cancel") {
    expect((await admin.call("job_cancel", { job_id: job })).status).toBe("cancelling");
  } else {
    first.network.goOffline();
    await expireLease(job);
    const peer = await startWorker({ script: [jobRuns({ steps: [session()], end: done("peer") })] });
    expect((await settled(job)).last.worker_id).toBe(peer.id);
    first.network.goOnline();
  }
  await until("agent stop in flight", () => (first.machine.countOf("environment.stop") === 1 ? true : null));
  expect(first.machine.alive()).toEqual([work.id]);
  finish.resolve(null);
  await until("agent exited before stop completed", () => (first.machine.alive().length === 0 ? true : null));
  expect(first.network.callsOf("job_finished")).toEqual([]);
  stop.resolve(null);
  await expectGone(work.id);
  const { last } = await settled(job);
  if (cause === "cancel") {
    expect(last).toMatchObject({ id: work.id, result: { reason: "completed" } });
    expect(remote.readFile(branchIn(work), "local.txt")).toBe("outcome");
    expect(forge.calls).toHaveLength(1);
  } else {
    expect(first.network.callsOf("lease_renew").at(-1)?.stale).toEqual([work.lease_id]);
    expect(first.network.callsOf("job_finished")).toEqual([]);
    expect(first.network.callsOf("job_publishing")).toEqual([]);
    expect(first.machine.transfers).toEqual([]);
    expect(remote.branches()).toEqual([MAIN]);
    expect(last.result?.summary).toBe("peer");
  }
});
