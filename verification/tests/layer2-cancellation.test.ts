import { expect, setDefaultTimeout, test } from "bun:test";
import { branchName } from "@nirvana/wire";
import { useCleanup } from "./helpers.ts";
import {
  checkpointOf,
  crash,
  done,
  eventsOf,
  expectCleaned,
  hang,
  jobRuns,
  MAIN,
  PUBLISH,
  publisherRuns,
  say,
  session,
  startWorld,
  until,
  WORK,
  writes,
} from "./layer2-helpers.ts";

setDefaultTimeout(30_000);
const defer = useCleanup();
const HANGING = [jobRuns({ steps: [session(), say("Working"), writes("w.txt", "w")], end: hang })];

test("a cancel stops the agent, keeps the transcript and drops the work", async () => {
  const { run, admin, remote, startWorker, create, statusIs, settled } = await startWorld(defer, { leaseTtlSeconds: 30 });
  const worker = await startWorker({ script: HANGING });
  const id = await create();
  await statusIs(id, "running");
  const renewals = worker.proxy.callsOf("lease_renew").length;
  await admin.call("job_cancel", { job_id: id });
  const { job, last } = await settled(id);
  expect(job.status).toBe("cancelled");
  expect(last.result).toMatchObject({ reason: "cancelled", agent: "claude", agent_session_id: "session-1" });
  // The notification leads to a renewal long before the next one is due.
  expect(worker.proxy.callsOf("lease_renew").length).toBeGreaterThan(renewals);
  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ bundle: { kind: "absent" }, result: null });
  expect(eventsOf(stored)).toContain("message");
  expect(worker.proxy.callsOf("job_publishing")).toEqual([]);
  expect(await remote.branches()).toEqual([MAIN]);
  await expectCleaned(run, worker, last.id);
});

test("one renewal for every lease tells which job is cancelled, and the other goes on", async () => {
  const { admin, startWorker, create, statusIs, settled, get } = await startWorld(defer, { leaseTtlSeconds: 30 });
  const worker = await startWorker({ script: HANGING });
  const [one, other] = [await create(), await create()];
  for (const id of [one, other]) await statusIs(id, "running");
  await admin.call("job_cancel", { job_id: one });
  expect((await settled(one)).job.status).toBe("cancelled");
  expect(worker.proxy.callsOf("lease_renew").some(({ params }) => params.lease_ids.length === 2)).toBe(true);
  expect((await get(other)).job.status).toBe("running");
  await admin.call("job_cancel", { job_id: other });
  await settled(other);
});

test("a cancelled job stays cancelled when its transcript cannot be stored", async () => {
  const { admin, startWorker, create, statusIs, settled } = await startWorld(defer);
  const worker = await startWorker({ script: HANGING });
  worker.proxy.failTransfers("PUT", 503, 503, 503);
  const id = await create();
  await statusIs(id, "running");
  await admin.call("job_cancel", { job_id: id });
  expect((await settled(id)).job.status).toBe("cancelled");
  expect(worker.proxy.transfers.map(({ status }) => status)).toEqual([503, 503, 503]);
});

test("a cancel during the preparation starts no agent", async () => {
  const { admin, remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker({ retryDelayMs: 300 });
  for (let time = 0; time < 2; time += 1) forge.failNext({ method: "forge_read_pr", reason: "transient_error" });
  const id = await create({ target_pr });
  await until("the preparation", () => (forge.calls.length > 0 ? true : null));
  await admin.call("job_cancel", { job_id: id });
  const { job, last } = await settled(id);
  expect(job.status).toBe("cancelled");
  expect(last.result).toMatchObject({ reason: "cancelled", agent: "claude", agent_session_id: null });
  expect(worker.runsOf("job", last.id)).toEqual([]);
  expect(worker.proxy.transfers).toEqual([]);
});

test("the answer to job_started tells of a cancel whose notification was missed", async () => {
  const { admin, startWorker, create, settled, statusIs } = await startWorld(defer, { leaseTtlSeconds: 30 });
  const worker = await startWorker({ script: HANGING, httpTimeoutMs: 5000 });
  const started = Promise.withResolvers<null>();
  const renewed = Promise.withResolvers<null>();
  worker.proxy.failNext("job_started", { kind: "hold_call", until: started.promise });
  const id = await create();
  await worker.proxy.waitForCall("job_started");
  worker.proxy.failNext("lease_renew", { kind: "hold_response", until: renewed.promise });
  await admin.call("job_cancel", { job_id: id });
  await statusIs(id, "cancelling");
  started.resolve(null);
  const { job, last } = await settled(id);
  renewed.resolve(null);
  expect(job.status).toBe("cancelled");
  expect(last.agent_session_id).toBe("session-1");
});

test("a cancel after the agent has ended changes nothing", async () => {
  const { admin, forge, startWorker, create, settled, executionOf } = await startWorld(defer);
  const publisher = publisherRuns({ steps: [session("p")], end: hang }, { ...PUBLISH, steps: PUBLISH.steps.slice(1) });
  const worker = await startWorker({ script: [jobRuns(WORK), publisher] });
  const id = await create(undefined, { idle_timeout: 1 });
  const { id: execution } = await executionOf(id);
  await until("the publishing agent", () => (worker.runsOf("publishing", execution).length > 0 ? true : null));
  expect((await admin.call("job_cancel", { job_id: id })).status).toBe("cancelling");
  const { job, last } = await settled(id);
  expect(job.status).toBe("completed");
  expect(last.pr).not.toBeNull();
  expect(forge.calls).toHaveLength(1);
});

test("a cancel that arrives while a crashed agent waits is honoured", async () => {
  const { admin, startWorker, create, statusIs, executionOf, settled } = await startWorld(defer, { leaseTtlSeconds: 30 });
  const runs = [
    { steps: [session(), say("One")], end: hang },
    { steps: [], end: crash },
    { steps: [], end: done() },
  ];
  const worker = await startWorker({ script: [jobRuns(...runs)] });
  const id = await create(undefined, { idle_timeout: 1 });
  await statusIs(id, "running");
  const { id: execution } = await executionOf(id);
  await worker.proxy.goOffline();
  await until("the crash", () => (worker.runsOf("job", execution).length === 2 ? true : null));
  await admin.call("job_cancel", { job_id: id });
  await Bun.sleep(300);
  await worker.proxy.goOnline();
  expect((await settled(id)).job.status).toBe("cancelled");
  expect(worker.runsOf("job", execution)).toHaveLength(2);
});
