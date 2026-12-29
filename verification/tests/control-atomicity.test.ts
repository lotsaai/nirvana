// Whether a refused or failed call has changed anything. Every request that would show it applies the expiry of leases
// first, so this looks at what the storage was asked to keep, and then at how the control plane goes on.
import { expect, test } from "bun:test";
import type { ErrorCode } from "@nirvana/wire";
import { CANCELLED, COMPLETED, FAILED, JOB, refused, startPlane, TAGS } from "../src/plane.ts";

const CLAIM = { tags: TAGS, capacity: 5, slots: 5, execution_ids: [] };

test("a call that Checks 1 to 3 refuse does not expire a lease that is due", async () => {
  const { admin, create, join, connect, state, expiry, jobOf, newKey } = await startPlane({ leaseTtlSeconds: 1 });
  const [worker, stranger] = [await join(), await join()];
  const job = await create();
  const grant = await worker.claimOne();
  await admin.call("job_cancel", { job_id: job });
  await expiry(grant);

  const { lease_id, execution_id } = grant;
  const finish = { key: newKey(), lease_id, execution_id, result: FAILED };
  const unregistered = await connect(worker.token);
  // Not registered, and not the owner either.
  const neither = await connect(stranger.token);
  const text = (method: string, params: object) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  const { socket } = worker;
  const before = state.committed.length;
  const raws = [
    ["not JSON", "{", -32700],
    ["wrong principal", text("job_list", {}), -32000],
    ["Check 1", text("job_finished", {}), -32602],
  ] as const;
  for (const [name, request, code] of raws) {
    expect(await socket.raw("job_finished", request), name).toMatchObject({ refusal: { code } });
    expect(state.committed.slice(before), name).toEqual([]);
  }
  const refusals: [string, () => Promise<object>, ErrorCode][] = [
    ["Check 1, slots", () => socket.call("lease_acquire", { ...CLAIM, slots: 6 }), -32602],
    ["Check 2, finish", () => unregistered.call("job_finished", finish), -32003],
    ["Check 2, renewal", () => unregistered.call("lease_renew", { lease_ids: [lease_id] }), -32003],
    ["Check 2, claim", () => unregistered.call("lease_acquire", CLAIM), -32003],
    ["Check 2 before 3, finish", () => neither.call("job_finished", finish), -32003],
    ["Check 2 before 3, renewal", () => neither.call("lease_renew", { lease_ids: [lease_id] }), -32003],
    ["Check 2 before 3, claim", () => neither.call("lease_acquire", { ...CLAIM, execution_ids: [execution_id] }), -32003],
    ["Check 3, finish", () => stranger.socket.call("job_finished", finish), -32005],
    ["Check 3, renewal", () => stranger.socket.call("lease_renew", { lease_ids: [lease_id] }), -32005],
    ["Check 3, claim", () => stranger.socket.call("lease_acquire", { ...CLAIM, execution_ids: [execution_id] }), -32005],
  ];
  for (const [name, call, code] of refusals) {
    await refused(call(), code);
    expect(state.committed.slice(before), name).toEqual([]);
  }
  // The first call that gets past them applies the expiry, and keeps that although it is refused itself.
  await refused(socket.call("job_finished", finish), -32001);
  expect(state.committed.slice(before)).toMatchObject([
    { kind: "attempt", value: { id: execution_id, lease: "cancelled" } },
    { kind: "job", value: { job: { id: job, status: "cancelled" } } },
  ]);
  expect((await jobOf(job)).status).toBe("cancelled");
});

test("a claim or a renewal whose answer cannot be made changes nothing", async () => {
  const { create, join, jobOf, executionsOf, state, storage, expiry, messages } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const jobs = [await create(), await create()];
  storage.grantFailure = new Error("no URL can be made");
  let before = state.committed.length;
  await refused(worker.claim(), -32603);
  expect(state.committed.slice(before)).toEqual([]);
  for (const job of jobs) expect([(await jobOf(job)).status, await executionsOf(job)]).toEqual(["queued", []]);

  storage.grantFailure = null;
  const grants = await worker.claim();
  expect(grants.map(({ job }) => job.id)).toEqual(jobs);
  const [grant] = grants;
  if (grant) await expiry(grant);
  const lease_ids = grants.map(({ lease_id }) => lease_id);
  storage.grantFailure = new Error("no URL can be made");
  before = state.committed.length;
  await refused(worker.socket.call("lease_renew", { lease_ids }), -32603);
  // Not even the expiry that it applied first is kept.
  expect(state.committed.slice(before)).toEqual([]);
  for (const job of jobs) expect((await jobOf(job)).status).toBe("queued");
  storage.grantFailure = null;
  expect((await worker.socket.call("lease_renew", { lease_ids })).leases).toMatchObject([{ status: "active" }, { status: "active" }]);
  for (const job of jobs) expect((await jobOf(job)).status).toBe("leased");
  expect(messages.entries.map(({ error }) => error?.message)).toEqual(["no URL can be made", "no URL can be made"]);
});

test("a decision that is not stored has not happened, for anyone", async () => {
  const { admin, create, join, jobOf, executionsOf, state, upload, time, newKey, startOf } = await startPlane({ notifyLimit: 100 });
  const worker = await join();
  const failure = new Error("the disk is full");
  const lost = async (call: () => Promise<object>) => {
    const before = state.committed.length;
    state.failNextCommit(failure);
    await refused(call(), -32603);
    expect(state.committed.slice(before)).toEqual([]);
  };
  await lost(() => admin.call("job_create", JOB));
  await time.settle();
  // Nobody is told of a job that there is not.
  expect(worker.socket.notifications).toEqual([]);
  expect((await admin.call("job_list", {})).items).toEqual([]);

  const job = await create();
  await lost(() => worker.claim());
  expect(await executionsOf(job)).toEqual([]);
  const grant = await worker.claimOne();
  const start = startOf(grant);
  await lost(() => worker.socket.call("job_started", start));
  expect((await jobOf(job)).status).toBe("leased");
  await worker.socket.call("job_started", start);
  await lost(() => admin.call("job_cancel", { job_id: job }));
  await time.settle();
  expect(worker.socket.notifications.filter(({ result }) => result.type === "cancel")).toEqual([]);
  expect((await jobOf(job)).status).toBe("running");
  await upload(grant.checkpoint_upload);
  const [publish, finish] = [newKey(), newKey()];
  // The lookup has found the checkpoint by then. Only the publication itself is not kept.
  await lost(() => worker.publish(grant, publish));
  expect((await jobOf(job)).status).toBe("running");
  expect((await executionsOf(job))[0]?.publishing_at).toBeNull();
  await worker.publish(grant, publish);
  expect((await jobOf(job)).status).toBe("publishing");
  await lost(() => worker.finish(grant, COMPLETED, finish));
  await refused(worker.finish(grant, CANCELLED, finish), -32004);
  await worker.finish(grant, COMPLETED, finish);
  expect((await jobOf(job)).status).toBe("completed");
});
