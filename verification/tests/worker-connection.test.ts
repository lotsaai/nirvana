import { expect, test } from "bun:test";
import { refuse } from "@nirvana/wire";
import { TAGS, only, COMPLETED } from "../src/plane.ts";
import { MAIN, PUBLISH, SCRIPT, done, hang, jobRuns, publisherRuns, say, session } from "../src/script.ts";
import { branchIn, checkpointOf, eventsOf, gate, methodsOf, useWorlds } from "../src/world.ts";

const startWorld = useWorlds();
const HANGING = [jobRuns({ steps: [session()], end: hang })];
const NOTHING = [jobRuns({ steps: [session()], end: done() })];
const REPORTS = ["job_started", "job_publishing", "job_finished"] as const;

test("the worker registers with what it is, and claims at once and then periodically", async () => {
  const { admin, startWorker, callOf } = await startWorld();
  const worker = await startWorker({ version: "9.9", capacity: 3 });
  const { params } = await callOf(worker, "lease_acquire", 3);
  expect(params).toEqual({ tags: TAGS, capacity: 3, slots: 3, execution_ids: [] });
  expect(worker.network.calls[0]).toMatchObject({ method: "worker_subscribe", params: { version: "9.9", capacity: 3, tags: TAGS } });
  expect(only((await admin.call("worker_list", {})).items)).toMatchObject({ active: true, version: "9.9", capacity: 3, tags: TAGS });
});

test("a notification leads to one claim after the interval", async () => {
  const { startWorker, create, settled, now, callOf } = await startWorld({ notifyLimit: 5 });
  const worker = await startWorker({ claimIntervalMs: 60_000, script: NOTHING });
  await callOf(worker, "lease_acquire");
  const announcedAt = now();
  const jobs = [await create(), await create()];
  const claim = await callOf(worker, "lease_acquire", 2);
  expect(now() - announcedAt).toBe(1000);
  expect(worker.network.notifications.filter((n) => n.type === "job_available").map((n) => n.callsBefore)).toEqual([2, 2]);
  expect(claim.leases?.map((lease) => lease.job.id)).toEqual(jobs);
  for (const job of jobs) expect((await settled(job)).job.status).toBe("completed");
});

test("a claim states the free slots and the executions that are held", async () => {
  const { startWorker, create, executionOf, admin, settled, until, callOf } = await startWorld();
  const job = await create(undefined, { weight: 2 });
  const worker = await startWorker({ capacity: 3, script: HANGING });
  const { id } = await executionOf(job);
  const held = await until(
    "a claim with one slot",
    () => worker.network.callsOf("lease_acquire").find(({ params }) => params.slots === 1) ?? null,
  );
  expect(held.params.execution_ids).toEqual([id]);

  // A full worker does not claim, until a slot is free again.
  const second = await create();
  await executionOf(second);
  const claims = worker.network.callsOf("lease_acquire").length;
  // Between two renewals there is time for three claims.
  await callOf(worker, "lease_renew", worker.network.callsOf("lease_renew").length + 2);
  expect(worker.network.callsOf("lease_acquire")).toHaveLength(claims);
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
  await until("a claim with two slots", () => worker.network.callsOf("lease_acquire").find(({ params }) => params.slots === 2) ?? null);
  await admin.call("job_cancel", { job_id: second });
  await settled(second);
});

test.each(REPORTS)("a %s whose answer is lost is sent again with the same key", async (method) => {
  // No renewal comes in between: after job_finished it would say that the lease is gone, which ends the report.
  const { startWorker, create, settled, forge, until } = await startWorld({ leaseTtlSeconds: 30 });
  const worker = await startWorker({ httpTimeoutMs: 200 });
  worker.network.failNext(method, { kind: "lose_response" });
  worker.network.failNext(method, { kind: "transient_error" });
  const { job } = await settled(await create());
  expect(job.status).toBe("completed");
  await until("the last answer", () => (worker.network.callsOf(method)[2]?.refusal === null ? true : null));
  const sent = worker.network.callsOf(method);
  expect(new Set(sent.map(({ params }) => params.key)).size).toBe(1);
  expect(worker.network.calls.every(({ connection }) => connection === 1)).toBe(true);
  expect(forge.calls).toHaveLength(1);
});

test.each(REPORTS)("a %s that is never answered costs the connection, and follows the renewal on the next one", async (method) => {
  const { startWorker, create, settled, until } = await startWorld();
  const worker = await startWorker({ httpTimeoutMs: 150 });
  for (let time = 0; time < 3; time += 1) worker.network.failNext(method, { kind: "transient_error" });
  const { job } = await settled(await create());
  expect(job.status).toBe("completed");
  const next = await until("the next claim", () => {
    const calls = methodsOf(worker, 2);
    return calls.includes("lease_acquire") ? calls : null;
  });
  expect(next.slice(0, 3)).toEqual(["worker_subscribe", "lease_renew", method]);
  const sent = worker.network.callsOf(method);
  expect(new Set(sent.map(({ params }) => params.key)).size).toBe(1);
  expect(sent.map(({ connection }) => connection)).toEqual([1, 1, 1, 2]);
});

test.each(REPORTS)("a %s has all its attempts again on the next connection", async (method) => {
  const { startWorker, create, settled } = await startWorld({ leaseTtlSeconds: 30 });
  const worker = await startWorker({ httpTimeoutMs: 150 });
  for (let time = 0; time < 5; time += 1) worker.network.failNext(method, { kind: "transient_error" });
  expect((await settled(await create())).job.status).toBe("completed");
  expect(worker.network.callsOf(method).map(({ connection }) => connection)).toEqual([1, 1, 1, 2, 2, 2]);
});

test("a claim that is never answered is given up, and the worker connects again", async () => {
  const { startWorker, until, callOf, create, settled, expectGone } = await startWorld();
  const worker = await startWorker({ capacity: 2, httpTimeoutMs: 100, claimIntervalMs: 500, script: NOTHING });
  await callOf(worker, "lease_acquire");
  for (let time = 0; time < 3; time += 1) worker.network.failNext("lease_acquire", { kind: "lose_response" });
  const jobs = [await create(), await create()];
  worker.network.dropConnections();
  const calls = await until("a third connection", () =>
    worker.network.calls.some(({ connection }) => connection === 3) ? worker.network.calls : null,
  );
  expect(calls.filter(({ connection }) => connection === 2).map(({ method }) => method)).toEqual([
    "worker_subscribe",
    "lease_acquire",
    "lease_acquire",
    "lease_acquire",
  ]);
  const lost = worker.network.callsOf("lease_acquire")[1]?.leases;
  expect(lost?.map((grant) => grant.job.id)).toEqual(jobs);
  for (const job of jobs) {
    const { executions, last } = await settled(job);
    expect(executions.map((e) => e.result?.reason ?? null)).toEqual([null, "completed"]);
    expect(executions[0]?.id).toBe(lost?.find((g) => g.job.id === job)?.execution_id);
    await expectGone(last.id);
  }
  const next = await callOf(worker, "lease_acquire", worker.network.callsOf("lease_acquire").length + 1);
  expect(next.params).toMatchObject({ slots: 2, execution_ids: [] });
  expect(next.leases).toEqual([]);
});

test("after a lost connection every lease is confirmed in one call, before anything else", async () => {
  const { admin, startWorker, create, executionOf, statusIs, settled, until } = await startWorld();
  const jobs = [await create(), await create()];
  const worker = await startWorker({ script: HANGING });
  for (const job of jobs) await statusIs(job, "running");
  const leases = await Promise.all(jobs.map(async (job) => (await executionOf(job)).lease_id));
  worker.network.dropConnections();
  await until("the next claim", () => (methodsOf(worker, 2).includes("lease_acquire") ? true : null));
  expect(methodsOf(worker, 2).slice(0, 3)).toEqual(["worker_subscribe", "lease_renew", "lease_acquire"]);
  const renewal = worker.network.callsOf("lease_renew").find(({ connection }) => connection === 2);
  expect(renewal?.params.lease_ids.toSorted()).toEqual(leases.toSorted());
  // The agents did not notice.
  for (const job of jobs) expect(worker.machine.jobRunsOf((await executionOf(job)).id)).toHaveLength(1);
  for (const job of jobs) await admin.call("job_cancel", { job_id: job });
  for (const job of jobs) await settled(job);
});

test("work that ends offline is published after the expired lease was revived", async () => {
  const { base, remote, forge, startWorker, create, settled, statusIs, callOf } = await startWorld({ leaseTtlSeconds: 1 });
  const script = [
    jobRuns({ steps: [session(), say("Working"), { kind: "write_file", path: "w", content: "w" }], end: done() }),
    publisherRuns(PUBLISH),
  ];
  const worker = await startWorker({ script });
  // Its answer is lost with the connection, so nothing can have been published before.
  worker.network.failNext("job_started", { kind: "drop_connection", goes_offline: true });
  const job = await create();
  await callOf(worker, "job_started");
  await statusIs(job, "queued");
  expect(worker.machine.alive()).toEqual([]);
  expect(
    worker.machine.effects.filter(({ name }) => name.startsWith("transfer.") || name.startsWith("forge.") || name === "repository.push"),
  ).toEqual([]);
  expect(forge.calls).toEqual([]);
  worker.network.goOnline();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.jobRunsOf(last.id)).toHaveLength(1);
  const branch = branchIn(last);
  if (!last.commit || !last.pr) throw new Error("missing publication");
  expect(remote.tip(branch)).toBe(last.commit);
  expect(remote.readFile(branch, "w")).toBe("w");
  expect(forge.pullRequest(last.pr)).toMatchObject({ branch, base: MAIN, commit: last.commit, draft: false });
  const stored = await checkpointOf(worker, last.id);
  expect(eventsOf(stored)).toEqual(["status", "message", "result"]);
  expect(stored.result).toMatchObject({ agent_session_id: "session-1", end: { kind: "completed" } });
  if (stored.bundle.kind !== "present") throw new Error("missing checkpoint work");
  expect(remote.verifyBundle({ bundle: stored.bundle.bytes, base, branch, tip: last.commit })).toEqual([last.commit]);
});

test("a report that is refused because the lease expired is sent again after a renewal", async () => {
  const { startWorker, create, settled, statusIs, callOf } = await startWorld({ leaseTtlSeconds: 1 });
  const worker = await startWorker({ script: NOTHING, httpTimeoutMs: 8000, retryDelayMs: 1000, claimIntervalMs: 60_000 });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_call", until: release.promise });
  await callOf(worker, "lease_acquire");
  const job = await create();
  await callOf(worker, "job_publishing");
  worker.network.failNext("lease_renew", { kind: "hold_call", until: release.promise });
  await statusIs(job, "queued");
  release.resolve(null);
  expect((await settled(job)).last.result?.reason).toBe("completed");
  const sent = worker.network.callsOf("job_publishing");
  expect(sent.map(({ refusal }) => refusal)).toEqual([-32002, null]);
  expect(new Set(sent.map(({ params }) => params.key)).size).toBe(1);
  expect(worker.network.calls.every(({ connection }) => connection === 1)).toBe(true);
});

test("a lease that ran out on an open connection is renewed before anything is published", async () => {
  const { remote, forge, startWorker, create, settled, time, expireLease, callOf } = await startWorld({ leaseTtlSeconds: 1 });
  const worker = await startWorker({ httpTimeoutMs: 10_000 });
  const [answer, renewal] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  worker.network.failNext("job_publishing", { kind: "hold_response", until: answer.promise });
  const job = await create();
  await callOf(worker, "job_publishing");
  worker.network.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  await expireLease(job);
  answer.resolve(null);
  await time.settle();
  expect(worker.machine.countOf("repository.push")).toBe(0);
  expect(remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
  renewal.resolve(null);
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(worker.machine.countOf("repository.push")).toBe(1);
  expect(worker.network.calls.every(({ connection }) => connection === 1)).toBe(true);
});

test("a renewal whose answer comes after the lease ran out does not let the worker publish", async () => {
  const { remote, forge, startWorker, joinByHand, create, settled, time, expireLease, callOf, expectGone } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const worker = await startWorker({ httpTimeoutMs: 10_000 });
  const [publishing, first, second, third] = [
    Promise.withResolvers<null>(),
    Promise.withResolvers<null>(),
    Promise.withResolvers<null>(),
    Promise.withResolvers<null>(),
  ];
  worker.network.failNext("job_publishing", { kind: "hold_response", until: publishing.promise });
  const job = await create();
  await callOf(worker, "job_publishing");
  const renewals = worker.network.callsOf("lease_renew").length;
  // The renewal that is due anyway, and the one that the worker waits for before it pushes.
  worker.network.failNext("lease_renew", { kind: "hold_response", until: first.promise });
  worker.network.failNext("lease_renew", { kind: "hold_response", until: second.promise });
  // The one after that says that the lease is gone. Until then the worker cannot know it.
  worker.network.failNext("lease_renew", { kind: "hold_response", until: third.promise });
  await callOf(worker, "lease_renew", renewals + 1);
  await expireLease(job);
  publishing.resolve(null);
  await time.settle();
  first.resolve(null);
  await callOf(worker, "lease_renew", renewals + 2);

  const other = await joinByHand();
  await expireLease(job);
  const grant = await other.claimOne();
  second.resolve(null);
  await callOf(worker, "lease_renew", renewals + 3);
  expect(worker.machine.countOf("repository.push")).toBe(0);
  expect(remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
  third.resolve(null);
  const [started] = worker.network.callsOf("job_started");
  if (!started) throw new Error("expected a start");
  await expectGone(started.params.execution_id);
  expect(worker.machine.countOf("repository.push")).toBe(0);
  expect(remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
  expect(worker.network.callsOf("job_finished")).toEqual([]);
  await other.renew(grant);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
  await settled(job);
});

test("a report that waits to be tried again is not sent when the lease is lost by then", async () => {
  const { startWorker, joinByHand, create, expireLease, settled, reach, now, callOf, expectGone } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const retryDelayMs = 2500;
  const worker = await startWorker({ script: NOTHING, httpTimeoutMs: 20_000, retryDelayMs });
  const renewal = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "transient_error" });
  const job = await create();
  const { params } = await callOf(worker, "job_publishing");
  const nextAttempt = now() + retryDelayMs;
  worker.network.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  const other = await joinByHand();
  await expireLease(job);
  const grant = await other.claimOne();
  // The answer says that the lease is gone, while the report still waits.
  renewal.resolve(null);
  await expectGone(params.execution_id);
  // The other worker keeps the job until the next attempt would come.
  while (now() < nextAttempt) {
    const { expires_at = grant.expires_at } = await other.renew(grant);
    await reach(Math.min(Date.parse(expires_at) - 1, nextAttempt));
  }
  expect(worker.network.callsOf("job_publishing").filter((call) => call.params.execution_id === params.execution_id)).toHaveLength(1);
  expect(worker.network.calls.every(({ connection }) => connection === 1)).toBe(true);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
  await settled(job);
});

test("a renewal is not tried again when the lease will have run out by then", async () => {
  const { admin, startWorker, create, statusIs, settled, until, callOf } = await startWorld({ leaseTtlSeconds: 3 });
  const worker = await startWorker({ script: HANGING, retryDelayMs: 2600 });
  const job = await create();
  await statusIs(job, "running");
  // It is due after a third of the lifetime. A retry would come 3.6 seconds after the lease was confirmed.
  worker.network.failNext("lease_renew", { kind: "transient_error" });
  await callOf(worker, "lease_renew");
  // An expired lease can be renewed as long as no one else has the job.
  await until("the next connection", () =>
    worker.network.callsOf("lease_renew").some(({ connection }) => connection === 2) ? true : null,
  );
  expect(worker.network.callsOf("lease_renew").filter(({ connection }) => connection === 1)).toHaveLength(1);
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
});

test("a worker that claims more often than it has to renew keeps the lease of its running job", async () => {
  const { admin, startWorker, joinByHand, create, statusIs, settled, get, callOf } = await startWorld();
  const worker = await startWorker({ capacity: 3, claimIntervalMs: 200, script: HANGING });
  const job = await create();
  await statusIs(job, "running");
  const other = await joinByHand();
  // More than two lifetimes of the lease.
  const claims = worker.network.callsOf("lease_acquire").length;
  for (let nth = 1; nth <= 25; nth += 1) {
    await callOf(worker, "lease_acquire", claims + nth);
    expect(await other.claim()).toEqual([]);
  }
  const { job: running, executions } = await get(job);
  expect(running.status).toBe("running");
  expect(executions).toHaveLength(1);
  expect(worker.network.callsOf("lease_acquire").length).toBeGreaterThan(10);
  await admin.call("job_cancel", { job_id: job });
  await settled(job);
});

test("a worker that has lost its job stops the agent, reports nothing and takes up other work", async () => {
  const { startWorker, joinByHand, create, get, statusIs, executionOf, admin, settled, until, expectGone } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const worker = await startWorker({ script: HANGING });
  const job = await create();
  await statusIs(job, "running");
  const { id } = await executionOf(job);
  worker.network.goOffline();
  await statusIs(job, "queued");
  // The agent goes on for as long as the job may still be its own.
  expect(worker.machine.alive().includes(id)).toBe(true);
  const other = await joinByHand();
  const grant = await other.claimOne();
  worker.network.goOnline();
  await expectGone(id);
  const claim = await until(
    "a claim without it",
    () =>
      worker.network.callsOf("lease_acquire").find(({ connection, params }) => connection > 1 && params.execution_ids.length === 0) ?? null,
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
  const { remote, startWorker, joinByHand, create, statusIs, settled, until, expectGone } = await startWorld({ leaseTtlSeconds: 1 });
  const worker = await startWorker({ script: [SCRIPT[0] ?? jobRuns(), publisherRuns({ steps: [session("p")], end: hang })] });
  const job = await create();
  await until("the publishing agent", () => {
    const [started] = worker.network.callsOf("job_started");
    return started && worker.machine.publishingRunsOf(started.params.execution_id).length > 0 ? true : null;
  });
  worker.network.goOffline();
  await statusIs(job, "queued");
  const other = await joinByHand();
  const grant = await other.claimOne();
  worker.network.goOnline();
  const [started] = worker.network.callsOf("job_started");
  if (!started) throw new Error("expected a start");
  await expectGone(started.params.execution_id);
  expect(worker.machine.transfers).toEqual([]);
  expect(remote.branches()).toHaveLength(1);
  await other.renew(grant);
  await other.finish(grant, { ...COMPLETED, reason: "failed" });
  expect((await settled(job)).last.id).toBe(grant.execution_id);
  expect(worker.network.callsOf("job_publishing")).toEqual([]);
  expect(worker.network.callsOf("job_finished")).toEqual([]);
});

for (const method of REPORTS) {
  test(`not_connected on ${method} requires reconnection and confirmation before exact replay`, async () => {
    const { startWorker, create, settled, expectGone } = await startWorld();
    const worker = await startWorker({ script: NOTHING });
    worker.network.failNext(method, {
      kind: "answer",
      text: (id) => JSON.stringify({ jsonrpc: "2.0", id, error: refuse(-32003).refusal }),
    });
    const { last, executions } = await settled(await create());
    expect(executions).toHaveLength(1);
    expect(last.result?.reason).toBe("completed");
    const [sent, replay] = worker.network.callsOf(method);
    expect(worker.network.callsOf(method).map((c) => c.connection)).toEqual([1, 2]);
    expect(replay?.params).toEqual(sent?.params);
    expect(methodsOf(worker, 2).slice(0, 2)).toEqual(["worker_subscribe", "lease_renew"]);
    expect(worker.network.callsOf("lease_renew").find((c) => c.connection === 2)?.params.lease_ids).toEqual([last.lease_id]);
    await expectGone(last.id);
  });
  test.each([-32001, -32602, -32004] as const)(`${method} refusal %i ends only that execution, without retrying`, async (code) => {
    const { startWorker, create, executionOf, expectGone, callOf, remote, forge, get, until, settled } = await startWorld({
      leaseTtlSeconds: 30,
    });
    const worker = await startWorker({ capacity: 2, script: NOTHING });
    const upload = gate();
    worker.machine.failNext("transfer.upload", { until: upload.promise });
    const sibling = await create();
    await until("sibling uploading", () => (worker.machine.countOf("transfer.upload") === 1 ? true : null));
    const held = await executionOf(sibling);
    const nextReport = worker.network.callsOf(method).length + 1;
    worker.network.failNext(method, { kind: "answer", text: (id) => JSON.stringify({ jsonrpc: "2.0", id, error: refuse(code).refusal }) });
    const job = await create();
    await callOf(worker, method, nextReport);
    const { id } = await executionOf(job);
    await expectGone(id);
    const free = await callOf(worker, "lease_acquire", worker.network.callsOf("lease_acquire").length + 1);
    expect(free.params).toMatchObject({ slots: 1, execution_ids: [held.id] });
    expect(free.connection).toBe(1);
    const reports = worker.network.calls.filter((call) => "execution_id" in call.params && call.params.execution_id === id);
    expect(reports.map((call) => call.method)).toEqual(REPORTS.slice(0, REPORTS.indexOf(method) + 1));
    expect((await get(job)).executions[0]?.result).toBeNull();
    expect(worker.machine.events.some((e) => e.kind === "destroyed" && e.execution === id)).toBe(true);
    expect(remote.branches()).toEqual([MAIN]);
    expect(forge.calls).toEqual([]);
    upload.resolve(null);
    const { last, executions } = await settled(sibling);
    expect(executions).toHaveLength(1);
    expect(last).toMatchObject({ id: held.id, result: { reason: "completed" } });
    await expectGone(held.id);
  });
}
