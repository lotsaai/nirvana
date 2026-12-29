import { expect, setDefaultTimeout, test } from "bun:test";

import { FaultProxy, SCRIPTED_AGENT } from "../src/index.ts";
import { TAGS, useCleanup } from "./helpers.ts";
import { COMPLETED, only } from "./layer1-helpers.ts";
import {
  done,
  expectCleaned,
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
  until,
  workspacedBin,
} from "./layer2-helpers.ts";

setDefaultTimeout(30_000);
const defer = useCleanup();
const HANGING = [jobRuns({ steps: [session()], end: hang })];
const NOTHING = [jobRuns({ steps: [session()], end: done() })];
const REPORTS = ["job_started", "job_publishing", "job_finished"] as const;

/** Starts the worker by hand, with a configuration that is valid but for this change. */
async function launch(change: Record<string, string> = {}) {
  const { run, url, admin, forge } = await startWorld(defer);
  const proxy = await FaultProxy.start({ upstream: url, evidence: run.evidence });
  defer(() => proxy.stop());
  const { token } = await admin.call("worker_add", { host: "configured" });
  const env = {
    ...run.newInstance("workspaced").env,
    NIRVANA_CONTROL_URL: proxy.url,
    NIRVANA_WORKER_TOKEN: token,
    NIRVANA_TAGS: JSON.stringify(TAGS),
    NIRVANA_FORGE_RPC_URL: forge.url,
    NIRVANA_AGENT_BIN: SCRIPTED_AGENT,
    ...change,
  };
  const child = Bun.spawn([workspacedBin()], { env, stdout: "ignore", stderr: "pipe" });
  defer(async () => {
    child.kill();
    await child.exited;
  });
  return { proxy, child };
}

test("the configuration that the next tests change is a valid one", async () => {
  const { proxy } = await launch();
  await proxy.waitForCall("lease_acquire");
  expect(proxy.callsOf("worker_subscribe").map(({ refusal }) => refusal)).toEqual([null]);
});

test.each([
  ["NIRVANA_CONTROL_URL", "", "NIRVANA_CONTROL_URL"],
  ["NIRVANA_CONTROL_URL", "nowhere", "NIRVANA_CONTROL_URL"],
  ["NIRVANA_WORKER_TOKEN", "", "NIRVANA_WORKER_TOKEN"],
  ["NIRVANA_DATA_DIR", "", "NIRVANA_DATA_DIR"],
  ["NIRVANA_TAGS", "", "NIRVANA_TAGS"],
  ["NIRVANA_TAGS", '{"os":"linux"}', "WorkerTags"],
  ["NIRVANA_CAPACITY", "0", "NIRVANA_CAPACITY"],
  ["NIRVANA_WORKSPACE_DRIVER", "svn", "NIRVANA_WORKSPACE_DRIVER"],
  ["NIRVANA_RETRY_DELAY_MS", "1.5", "NIRVANA_RETRY_DELAY_MS"],
  ["BUN_FEATURE_FLAG_NO_ORPHANS", "1", "BUN_FEATURE_FLAG_NO_ORPHANS"],
])("workspaced does not start with %s=%p, and says so", async (name, value, named) => {
  const { proxy, child } = await launch({ [name]: value });
  expect(await child.stderr.text()).toContain(named);
  expect(await child.exited).not.toBe(0);
  expect(proxy.acceptedConnections).toBe(0);
});

test("the worker registers with what it is, and claims at once and then periodically", async () => {
  const { admin, startWorker } = await startWorld(defer);
  const { proxy } = await startWorker({ version: "9.9", capacity: 3 });
  const { params } = await proxy.waitForCall("lease_acquire", { nth: 3 });
  expect(params).toEqual({ tags: TAGS, capacity: 3, slots: 3, execution_ids: [] });
  expect(proxy.calls[0]).toMatchObject({ method: "worker_subscribe", params: { version: "9.9", capacity: 3, tags: TAGS } });
  expect(only((await admin.call("worker_list", {})).items)).toMatchObject({ active: true, version: "9.9", capacity: 3, tags: TAGS });
});

test("a notification leads to one claim after the interval", async () => {
  const { startWorker, create, settled } = await startWorld(defer, { notifyLimit: 5 });
  const { proxy } = await startWorker({ claimIntervalMs: 60_000, script: NOTHING });
  await proxy.waitForCall("lease_acquire");
  const announcedAt = Date.now();
  const jobs = [await create(), await create()];
  await proxy.waitForCall("lease_acquire", { nth: 2 });
  expect(Date.now() - announcedAt).toBeGreaterThanOrEqual(900);
  for (const job of jobs) expect((await settled(job)).job.status).toBe("completed");
  // Both jobs came with that claim. The others follow a slot that became free.
  expect(proxy.callsOf("lease_acquire")[2]?.params.slots ?? 5).toBeGreaterThan(3);
});

test("a claim states the free slots and the executions that are held", async () => {
  const { startWorker, create, executionOf, admin, settled } = await startWorld(defer);
  const job = await create(undefined, { weight: 2 });
  const { proxy } = await startWorker({ capacity: 3, script: HANGING });
  const { id } = await executionOf(job);
  const held = await until("a claim with one slot", () => proxy.callsOf("lease_acquire").find(({ params }) => params.slots === 1) ?? null);
  expect(held.params.execution_ids).toEqual([id]);

  // A full worker does not claim, until a slot is free again.
  const second = await create();
  await executionOf(second);
  const claims = proxy.callsOf("lease_acquire").length;
  await Bun.sleep(600);
  expect(proxy.callsOf("lease_acquire")).toHaveLength(claims);
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
  await until("a claim with two slots", () => proxy.callsOf("lease_acquire").find(({ params }) => params.slots === 2) ?? null);
  await admin.call("job_cancel", { job_id: second });
  await settled(second);
});

test.each(REPORTS)("a %s whose answer is lost is sent again with the same key", async (method) => {
  // No renewal comes in between: after job_finished it would say that the lease is gone, which ends the report.
  const { startWorker, create, settled, forge } = await startWorld(defer, { leaseTtlSeconds: 30 });
  const { proxy } = await startWorker({ httpTimeoutMs: 200 });
  proxy.failNext(method, { kind: "lose_response" });
  proxy.failNext(method, { kind: "transient_error" });
  const { job } = await settled(await create());
  expect(job.status).toBe("completed");
  await until("the last answer", () => (proxy.callsOf(method)[2]?.refusal === null ? true : null));
  const sent = proxy.callsOf(method);
  expect(new Set(sent.map(({ params }) => params.key)).size).toBe(1);
  expect(proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
  expect(forge.calls).toHaveLength(1);
});

test.each(REPORTS)("a %s that is never answered costs the connection, and follows the renewal on the next one", async (method) => {
  const { startWorker, create, settled } = await startWorld(defer);
  const { proxy, ...worker } = await startWorker({ httpTimeoutMs: 150 });
  for (let time = 0; time < 3; time += 1) proxy.failNext(method, { kind: "transient_error" });
  const { job } = await settled(await create());
  expect(job.status).toBe("completed");
  const next = await until("the next claim", () => {
    const calls = methodsOf({ proxy, ...worker }, 2);
    return calls.includes("lease_acquire") ? calls : null;
  });
  expect(next.slice(0, 3)).toEqual(["worker_subscribe", "lease_renew", method]);
  const sent = proxy.callsOf(method);
  expect(new Set(sent.map(({ params }) => params.key)).size).toBe(1);
  expect(sent.map(({ connection }) => connection)).toEqual([1, 1, 1, 2]);
});

test("a claim that is never answered is given up, and the worker connects again", async () => {
  const { startWorker } = await startWorld(defer);
  const { proxy } = await startWorker({ httpTimeoutMs: 100, claimIntervalMs: 60_000 });
  await proxy.waitForCall("lease_acquire");
  for (let time = 0; time < 3; time += 1) proxy.failNext("lease_acquire", { kind: "lose_response" });
  proxy.dropConnections();
  const calls = await until("a third connection", () => (proxy.calls.some(({ connection }) => connection === 3) ? proxy.calls : null));
  expect(calls.filter(({ connection }) => connection === 2).map(({ method }) => method)).toEqual([
    "worker_subscribe",
    "lease_acquire",
    "lease_acquire",
    "lease_acquire",
  ]);
});

test("after a lost connection every lease is confirmed in one call, before anything else", async () => {
  const { admin, startWorker, create, executionOf, statusIs, settled } = await startWorld(defer);
  const jobs = [await create(), await create()];
  const worker = await startWorker({ script: HANGING });
  for (const job of jobs) await statusIs(job, "running");
  const leases = await Promise.all(jobs.map(async (job) => (await executionOf(job)).lease_id));
  worker.proxy.dropConnections();
  await until("the next claim", () => (methodsOf(worker, 2).includes("lease_acquire") ? true : null));
  expect(methodsOf(worker, 2).slice(0, 3)).toEqual(["worker_subscribe", "lease_renew", "lease_acquire"]);
  const renewal = worker.proxy.callsOf("lease_renew").find(({ connection }) => connection === 2);
  expect(renewal?.params.lease_ids.toSorted()).toEqual(leases.toSorted());
  // The agents did not notice.
  for (const job of jobs) expect(worker.runsOf("job", (await executionOf(job)).id)).toHaveLength(1);
  for (const job of jobs) await admin.call("job_cancel", { job_id: job });
  for (const job of jobs) await settled(job);
});

test("a connection without a pong is given up", async () => {
  const { startWorker } = await startWorld(defer);
  const worker = await startWorker({ claimIntervalMs: 60_000, pingIntervalMs: 100, pongTimeoutMs: 100 });
  await worker.proxy.waitForCall("lease_acquire");
  // The pongs keep it.
  await Bun.sleep(500);
  expect(worker.proxy.acceptedConnections).toBe(1);
  worker.proxy.freeze();
  await until("another connection", () => (worker.proxy.acceptedConnections > 1 ? true : null));
  worker.proxy.thaw();
  await until("the next claim", () => (worker.proxy.callsOf("lease_acquire").length > 1 ? true : null));
});

test("work that ends offline is published after the expired lease was revived", async () => {
  const { startWorker, create, settled, statusIs } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const script = [
    jobRuns({ steps: [session(), say("Working"), { kind: "write_file", path: "w", content: "w" }], end: done() }),
    publisherRuns(PUBLISH),
  ];
  const worker = await startWorker({ script });
  // Its answer is lost with the connection, so nothing can have been published before.
  worker.proxy.failNext("job_started", { kind: "drop_connection" });
  const job = await create();
  await worker.proxy.waitForCall("job_started");
  await worker.proxy.goOffline();
  await statusIs(job, "queued");
  worker.proxy.goOnline();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.runsOf("job", last.id)).toHaveLength(1);
});

test("a report that is refused because the lease expired is sent again after a renewal", async () => {
  const { startWorker, create, settled, statusIs } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const { proxy } = await startWorker({ script: NOTHING, httpTimeoutMs: 8000, retryDelayMs: 1000, claimIntervalMs: 60_000 });
  const release = Promise.withResolvers<null>();
  proxy.failNext("job_publishing", { kind: "hold_call", until: release.promise });
  await proxy.waitForCall("lease_acquire");
  const job = await create();
  await proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  proxy.failNext("lease_renew", { kind: "hold_call", until: release.promise });
  await statusIs(job, "queued");
  release.resolve(null);
  expect((await settled(job)).last.result?.reason).toBe("completed");
  const sent = proxy.callsOf("job_publishing");
  expect(sent.map(({ refusal }) => refusal)).toEqual([-32002, null]);
  expect(new Set(sent.map(({ params }) => params.key)).size).toBe(1);
  expect(proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
});

test("a lease that ran out on an open connection is renewed before anything is published", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const { proxy } = await startWorker({ httpTimeoutMs: 10_000 });
  const [answer, renewal] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  proxy.failNext("job_publishing", { kind: "hold_response", until: answer.promise });
  const job = await create();
  await proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  proxy.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  await Bun.sleep(1500);
  answer.resolve(null);
  await Bun.sleep(500);
  expect(await remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
  renewal.resolve(null);
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
});

test("a renewal whose answer comes after the lease ran out does not let the worker publish", async () => {
  const { run, remote, forge, startWorker, joinByHand, create, settled } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const worker = await startWorker({ httpTimeoutMs: 10_000 });
  const { proxy } = worker;
  const [publishing, first, second, third] = [
    Promise.withResolvers<null>(),
    Promise.withResolvers<null>(),
    Promise.withResolvers<null>(),
    Promise.withResolvers<null>(),
  ];
  proxy.failNext("job_publishing", { kind: "hold_response", until: publishing.promise });
  const job = await create();
  await proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const renewals = proxy.callsOf("lease_renew").length;
  // The renewal that is due anyway, and the one that the worker waits for before it pushes.
  proxy.failNext("lease_renew", { kind: "hold_response", until: first.promise });
  proxy.failNext("lease_renew", { kind: "hold_response", until: second.promise });
  // The one after that says that the lease is gone. Until then the worker cannot know it.
  proxy.failNext("lease_renew", { kind: "hold_response", until: third.promise });
  await proxy.waitForCall("lease_renew", { nth: renewals + 1 });
  await Bun.sleep(1200);
  publishing.resolve(null);
  await Bun.sleep(100);
  first.resolve(null);
  await proxy.waitForCall("lease_renew", { nth: renewals + 2 });

  const other = await joinByHand();
  const grant = await until("the takeover", async () => (await other.claim())[0] ?? null);
  second.resolve(null);
  await Bun.sleep(700);
  expect(await remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
  third.resolve(null);
  const [started] = proxy.callsOf("job_started");
  if (!started) throw new Error("expected a start");
  await expectCleaned(run, worker, started.params.execution_id);
  expect(await remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
  expect(proxy.callsOf("job_finished")).toEqual([]);
  await other.renew(grant);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
  await settled(job);
});

test("a report that waits to be tried again is not sent when the lease is lost by then", async () => {
  const { run, startWorker, joinByHand, create, settled } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const worker = await startWorker({ script: NOTHING, httpTimeoutMs: 20_000, retryDelayMs: 2500 });
  const { proxy } = worker;
  const renewal = Promise.withResolvers<null>();
  proxy.failNext("job_publishing", { kind: "transient_error" });
  const job = await create();
  const { params } = await proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  proxy.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  const other = await joinByHand();
  const grant = await until("the other claim", async () => (await other.claim())[0] ?? null);
  // The answer says that the lease is gone, while the report still waits.
  renewal.resolve(null);
  await expectCleaned(run, worker, params.execution_id);
  // Past the time of the next attempt, while the other worker keeps the job.
  for (let time = 0; time < 7; time += 1) {
    await Bun.sleep(400);
    await other.renew(grant);
  }
  expect(proxy.callsOf("job_publishing").filter((call) => call.params.execution_id === params.execution_id)).toHaveLength(1);
  expect(proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
  await settled(job);
});

test("a renewal is not tried again when the lease will have run out by then", async () => {
  const { admin, startWorker, create, statusIs, settled } = await startWorld(defer, { leaseTtlSeconds: 3 });
  const { proxy } = await startWorker({ script: HANGING, retryDelayMs: 2600 });
  const job = await create();
  await statusIs(job, "running");
  // It is due after a third of the lifetime. A retry would come 3.6 seconds after the lease was confirmed.
  proxy.failNext("lease_renew", { kind: "transient_error" });
  await proxy.waitForCall("lease_renew");
  await Bun.sleep(3200);
  expect(proxy.callsOf("lease_renew").filter(({ connection }) => connection === 1)).toHaveLength(1);
  // An expired lease can be renewed as long as no one else has the job.
  await until("the next connection", () => (proxy.callsOf("lease_renew").some(({ connection }) => connection === 2) ? true : null));
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
});

test("a worker that claims more often than it has to renew keeps the lease of its running job", async () => {
  const { admin, startWorker, joinByHand, create, statusIs, settled, get } = await startWorld(defer);
  const worker = await startWorker({ capacity: 3, claimIntervalMs: 200, script: HANGING });
  const job = await create();
  await statusIs(job, "running");
  const other = await joinByHand();
  // More than two lifetimes of the lease.
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    expect(await other.claim()).toEqual([]);
    await Bun.sleep(100);
  }
  const { job: running, executions } = await get(job);
  expect(running.status).toBe("running");
  expect(executions).toHaveLength(1);
  expect(worker.proxy.callsOf("lease_acquire").length).toBeGreaterThan(10);
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
});

test("a worker that has lost its job stops the agent, reports nothing and takes up other work", async () => {
  const { run, startWorker, joinByHand, create, get, statusIs, executionOf, admin, settled } = await startWorld(defer, {
    leaseTtlSeconds: 1,
  });
  const worker = await startWorker({ script: HANGING });
  const job = await create();
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  await worker.proxy.goOffline();
  await statusIs(job, "queued");
  // The agent goes on for as long as the job may still be its own.
  expect((await run.watch.alive()).some(({ executionId }) => executionId === id)).toBe(true);
  const other = await joinByHand();
  const grant = await other.claimOne();
  worker.proxy.goOnline();
  await expectCleaned(run, worker, id);
  const claim = await until(
    "a claim without it",
    () =>
      worker.proxy.callsOf("lease_acquire").find(({ connection, params }) => connection > 1 && params.execution_ids.length === 0) ?? null,
  );
  expect(claim.params.slots).toBe(5);
  expect(methodsOf(worker, 2).filter((method) => method.startsWith("job_"))).toEqual([]);

  await other.renew(grant);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
  expect((await get(job)).job.status).toBe("failed");
  const next = await create();
  await statusIs(next, "running");
  await admin.call("job_cancel", { job_id: next });
  await settled(next);
});

test("a job that was lost while its work is published is not reported", async () => {
  const { run, remote, startWorker, joinByHand, create, statusIs } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const worker = await startWorker({ script: [SCRIPT[0] ?? jobRuns(), publisherRuns({ steps: [session("p")], end: hang })] });
  const job = await create();
  await until("the publishing agent", () => {
    const [started] = worker.proxy.callsOf("job_started");
    return started && worker.runsOf("publishing", started.params.execution_id).length > 0 ? true : null;
  });
  await worker.proxy.goOffline();
  await statusIs(job, "queued");
  const other = await joinByHand();
  const grant = await other.claimOne();
  worker.proxy.goOnline();
  const [started] = worker.proxy.callsOf("job_started");
  if (!started) throw new Error("expected a start");
  await expectCleaned(run, worker, started.params.execution_id);
  expect(worker.proxy.transfers).toEqual([]);
  expect(await remote.branches()).toHaveLength(1);
  await other.renew(grant);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
});
