import { expect, test } from "bun:test";
import type { LeaseGrant, RequiredTags, WorkerRole, WorkerTags } from "@nirvana/wire";
import { FAILED, JOB, TAGS, refused, startPlane } from "../src/plane.ts";

const jobsOf = async (claim: Promise<readonly LeaseGrant[]>) => (await claim).map(({ job }) => job.id);

test("a claim makes the lease and the execution of the job", async () => {
  const { create, join, executionsOf, now } = await startPlane({ leaseTtlSeconds: 7, notifyIntervalSeconds: 3 });
  const worker = await join();
  const job = await create();
  const before = now();
  const { lease_ttl, notify_interval, leases } = await worker.socket.call("lease_acquire", {
    tags: TAGS,
    capacity: 1,
    slots: 1,
    execution_ids: [],
  });
  expect([lease_ttl, notify_interval]).toEqual([7, 3]);
  const [grant] = leases;
  expect(grant).toMatchObject({ job: { id: job, status: "leased" } });
  expect(grant).not.toContainAnyKeys(["resume", "publishing"]);
  const lifetime = Date.parse(grant?.expires_at ?? "") - before;
  expect(lifetime).toBe(7000);
  expect(await executionsOf(job)).toMatchObject([
    { id: grant?.execution_id, lease_id: grant?.lease_id, worker_id: worker.id, agent: null, workspace: null, result: null },
  ]);
  expect(await worker.claim()).toEqual([]);
});

test("a worker matches when it has an accepted value for every required tag", async () => {
  const { admin, create, join } = await startPlane();
  const gpuless: WorkerTags = { os: "linux", arch: "x64", agents: ["claude", "pi"], type: "host" };
  const worker = await join(gpuless);
  const cases: [RequiredTags, WorkerTags, boolean][] = [
    [{}, gpuless, true],
    [{ os: ["macos", "linux"], arch: ["x64"], agents: ["other", "pi"], type: ["host"] }, gpuless, true],
    [{ os: ["linux"], arch: ["arm64"] }, gpuless, false],
    [{ agents: ["other"] }, gpuless, false],
    [{ type: ["sandbox"] }, gpuless, false],
    [{ gpu: ["a100"] }, gpuless, false],
    [{ gpu: ["a100"] }, { ...gpuless, gpu: "a100" }, true],
    [{ role: ["neutral"] }, gpuless, true],
    [{ role: ["heavy"] }, gpuless, false],
    [{ role: ["heavy"] }, { ...gpuless, role: "heavy" }, true],
  ];
  for (const [required_tags, tags, isMatch] of cases) {
    const job = await create({ ...JOB, required_tags });
    // The queue uses the tags of the claim, and not those of the registration.
    expect(await jobsOf(worker.claim({ tags })), JSON.stringify(required_tags)).toEqual(isMatch ? [job] : []);
    await admin.call("job_cancel", { job_id: job });
  }
});

test.each([
  ["neutral", ["urgent", "light", "heavy", "light2", "low"]],
  ["heavy", ["urgent", "heavy", "light", "light2", "low"]],
  ["light", ["urgent", "light", "light2", "heavy", "low"]],
] as const)("a %s worker gets the jobs by priority, then in its own order, then by id", async (role, expected) => {
  const { create, join } = await startPlane();
  for (const [title, priority, weight] of [
    ["low", 10, 1],
    ["light", 50, 1],
    ["heavy", 50, 3],
    ["light2", 50, 1],
    ["urgent", 90, 2],
  ] as const) {
    await create({ ...JOB, title, priority, weight });
  }
  const worker = await join({ ...TAGS, role });
  const grants = await worker.claim({ capacity: 8, slots: 8 });
  expect(grants.map(({ job }) => job.title)).toEqual([...expected]);
});

test.each([
  ["neutral", ["first"]],
  ["heavy", ["first"]],
  ["light", ["first", "last"]],
] as const)("for a %s worker, a job that does not fit in the free slots: %p", async (role: WorkerRole, expected) => {
  const { create, join } = await startPlane();
  await create({ ...JOB, title: "first", weight: 1, priority: 90 });
  await create({ ...JOB, title: "heavy", weight: 4, priority: 70 });
  await create({ ...JOB, title: "last", weight: 1 });
  const worker = await join({ ...TAGS, role });
  const grants = await worker.claim({ capacity: 5, slots: 3 });
  expect(grants.map(({ job }) => job.title)).toEqual([...expected]);
});

test.each(["neutral", "heavy", "light"] as const)("a %s worker passes over what is heavier than its capacity", async (role) => {
  const { create, join, jobOf } = await startPlane();
  const oversize = await create({ ...JOB, weight: 6, priority: 100 });
  const job = await create();
  const worker = await join({ ...TAGS, role });
  expect(await jobsOf(worker.claim({ capacity: 5, slots: 5 }))).toEqual([job]);
  expect((await jobOf(oversize)).status).toBe("queued");
});

test("a worker is not given a job whose last attempt it still holds, and that job blocks nothing", async () => {
  const { create, join, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const other = await join();
  const job = await create({ ...JOB, priority: 90, weight: 5 });
  const grant = await worker.claimOne();
  await expiry(grant);
  const small = await create();
  const held = { execution_ids: [grant.execution_id] };
  expect(await jobsOf(worker.claim({ ...held, slots: 1 }))).toEqual([small]);
  const second = await other.claimOne();
  expect(second.job.id).toBe(job);
  await expiry(second);
  // Its own attempt is not the last one any more.
  expect(await jobsOf(worker.claim(held))).toContain(job);
});

test("a batch skips a live publication and its own expired attempt, and reassigns an expired publication", async () => {
  const { create, join, executionsOf, time } = await startPlane({ leaseTtlSeconds: 2 });
  const publisher = await join();
  const claimant = await join();
  const expired = await create({ ...JOB, priority: 80 });
  const published = await publisher.claimAndPublish();
  const held = await create({ ...JOB, priority: 90 });
  const own = await claimant.claimOne();
  await time.advance(1000);
  const active = await create({ ...JOB, priority: 100 });
  const live = await publisher.claimAndPublish();
  await time.advance(1000);
  const fresh = await create();

  const grants = await claimant.claim({ slots: 2, execution_ids: [own.execution_id] });
  expect(grants).toMatchObject([
    { job: { id: expired, status: "publishing" }, publishing: { work_execution_id: published.execution_id } },
    { job: { id: fresh, status: "leased" } },
  ]);
  expect(await executionsOf(active)).toMatchObject([{ id: live.execution_id }]);
  expect(await executionsOf(held)).toMatchObject([{ id: own.execution_id }]);
  expect(await publisher.renew(published)).toMatchObject({ status: "stale" });
  expect(await publisher.renew(live)).toMatchObject({ status: "active" });
});

test("a claim that names an execution which is not the worker's own is refused, and claims nothing", async () => {
  const { create, join, jobOf, executionsOf, expiry, newExecutionId } = await startPlane({ leaseTtlSeconds: 1 });
  const former = await join();
  const worker = await join();
  const settled = await create();
  const own = await worker.claimOne();
  await worker.finish(own, FAILED);
  const job = await create();
  const foreign = await former.claimOne();
  await expiry(foreign);
  for (const id of [newExecutionId(), foreign.execution_id]) {
    for (const execution_ids of [[id], [own.execution_id, id]]) await refused(worker.claim({ execution_ids }), -32005);
  }
  expect((await jobOf(job)).status).toBe("queued");
  expect(await executionsOf(job)).toHaveLength(1);
  // The slots are checked before, and an execution of its own that has ended is still its own.
  await refused(worker.claim({ execution_ids: [foreign.execution_id], capacity: 1, slots: 2 }), -32602);
  expect(await jobsOf(worker.claim({ execution_ids: [own.execution_id] }))).toEqual([job]);
  expect((await jobOf(settled)).status).toBe("failed");
});

test("claims at the same time never share a job", async () => {
  const { create, join } = await startPlane();
  const workers = [await join(), await join(), await join()];
  const jobs = [await create(), await create(), await create(), await create()];
  const claimed = await Promise.all(workers.map((worker) => jobsOf(worker.claim({ slots: 2 }))));
  expect(claimed.flat().toSorted()).toEqual(jobs);
});

test("a new job is announced to every registered worker, within the rate", async () => {
  const notifyIntervalSeconds = 1;
  const { create, join, connect, addWorker, time, reach, now } = await startPlane({ notifyLimit: 2, notifyIntervalSeconds });
  // Nobody hears this one, so it does not count.
  await create();
  const workers = [await join(), await join()];
  const unregistered = await connect((await addWorker()).token);
  const count = () => workers.map(({ socket }) => socket.notifications.length);
  await create();
  await create();
  await time.settle();
  expect(count()).toEqual([2, 2]);
  await create();
  await time.settle();
  expect(count()).toEqual([2, 2]);
  await reach(now() + notifyIntervalSeconds * 1000);
  // The one beyond the rate is not made up for.
  expect(count()).toEqual([2, 2]);
  await create();
  await time.settle();
  expect(count()).toEqual([3, 3]);
  expect(unregistered.notifications).toEqual([]);
});

test("a queued job that goes is announced while others are still queued", async () => {
  const { admin, create, join, time } = await startPlane({ notifyLimit: 100 });
  const [, cancelled, deleted] = [await create(), await create(), await create(), await create()] as const;
  const worker = await join();
  const heard = async (nth: number) => {
    await time.settle();
    expect(worker.socket.notifications.map(({ result }) => result.type)).toEqual(Array.from({ length: nth }, () => "job_available"));
  };
  const [claimed] = await worker.claim({ slots: 1 });
  await heard(1);
  await admin.call("job_cancel", { job_id: cancelled });
  await heard(2);
  await admin.call("job_delete", { job_id: deleted });
  await heard(3);
  // The last one leaves nothing to announce, and a job that ends was not queued.
  const [last] = await worker.claim({ slots: 1 });
  for (const grant of [claimed, last]) if (grant) await worker.finish(grant, FAILED);
  await time.settle();
  expect(worker.socket.notifications).toHaveLength(3);
});

test("a cancel is told to the holder only, once", async () => {
  const { admin, create, join, time } = await startPlane();
  const holder = await join();
  const other = await join();
  const job = await create();
  await holder.claimOne();
  for (let times = 0; times < 2; times += 1) {
    expect(await admin.call("job_cancel", { job_id: job })).toEqual({ job_id: job, status: "cancelling" });
  }
  await time.settle();
  const cancels = [holder, other].map(({ socket }) => socket.notifications.filter(({ result }) => result.type === "cancel").length);
  expect(cancels).toEqual([1, 0]);
});
