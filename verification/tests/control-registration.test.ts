import { expect, test } from "bun:test";
import { subscriptionId } from "@nirvana/wire";
import { FAILED, JOB, refused, rejection, startPlane, TAGS } from "../src/plane.ts";

const SUBSCRIBE = { version: "2", capacity: 3, tags: TAGS };
const CLAIM = { tags: TAGS, capacity: 1, slots: 1, execution_ids: [] };
const MB = 1024 ** 2;
const YEAR = 365 * 24 * 3600;

test("multi-year durations still give valid timestamps", async () => {
  const { create, join } = await startPlane({
    leaseTtlSeconds: 2 * YEAR,
    checkpointUrlTtlSeconds: 2 * YEAR,
    notifyIntervalSeconds: 2 * YEAR,
  });
  const worker = await join();
  await create();
  const grant = await worker.claimOne();
  const end = "2028-03-03T05:06:07.000Z";
  expect<string[]>([grant.expires_at, grant.checkpoint_upload.expires_at]).toEqual([end, end]);
  expect(await worker.renew(grant)).toMatchObject({ status: "active" });
});

test("a wrong or foreign token is refused before the request is looked at", async () => {
  const { admin, adminWith, open, addWorker } = await startPlane();
  const { token } = await addWorker();
  for (const wrong of ["", "wrong", "admin-token"]) expect(await open(wrong)).toBeNull();
  for (const wrong of ["", "wrong", token]) {
    await refused(adminWith(wrong).call("job_list", {}), -32000);
    // Not even invalid JSON is looked at.
    expect(await adminWith(wrong).raw("job_list", "{")).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32000 } });
  }
  expect((await admin.call("worker_list", {})).items).toHaveLength(1);
});

test("a method of the other principal is unauthorized, whatever its params", async () => {
  const { admin, join } = await startPlane();
  const worker = await join();
  const request = (method: string, params: string) => `{"jsonrpc":"2.0","id":1,"method":"${method}","params":${params}}`;
  for (const params of ["{}", "5"]) {
    expect(await worker.socket.raw("job_list", request("job_list", params))).toMatchObject({ id: 1, refusal: { code: -32000 } });
    expect(await admin.raw("lease_renew", request("lease_renew", params))).toMatchObject({ id: 1, refusal: { code: -32000 } });
  }
  expect((await admin.call("job_list", {})).items).toEqual([]);
});

test("ids are echoed with value and type, and what is not a request is refused, for both principals", async () => {
  const { admin, join } = await startPlane();
  const { socket } = await join();
  for (const id of ["1", 1, "a", 0, -1, Number.MAX_SAFE_INTEGER]) {
    const list = JSON.stringify({ jsonrpc: "2.0", id, method: "job_list", params: {} });
    expect(await admin.raw("job_list", list)).toEqual({ kind: "result", id, result: { items: [], next: null } });
    const claim = JSON.stringify({ jsonrpc: "2.0", id, method: "lease_acquire", params: CLAIM });
    expect(await socket.raw("lease_acquire", claim)).toMatchObject({ kind: "result", id, result: { leases: [] } });
  }
  for (const [text, code] of [
    ["{", -32700],
    ["[]", -32600],
    ['{"jsonrpc":"2.0","id":1,"method":"nope","params":{}}', -32601],
    ['{"jsonrpc":"2.0","id":1,"method":"forge_find_pr","params":{}}', -32601],
  ] as const) {
    expect(await admin.raw("job_list", text)).toMatchObject({ kind: "refusal", refusal: { code } });
    expect(await socket.raw("lease_acquire", text)).toMatchObject({ kind: "refusal", refusal: { code } });
  }
  const noLimit = '{"jsonrpc":"2.0","id":1,"method":"job_list","params":{"limit":0}}';
  expect(await admin.raw("job_list", noLimit)).toMatchObject({ refusal: { code: -32602 } });
  const noSlots = '{"jsonrpc":"2.0","id":1,"method":"lease_acquire","params":{"slots":0}}';
  expect(await socket.raw("lease_acquire", noSlots)).toMatchObject({ refusal: { code: -32602 } });
});

test("a request beyond 8 MB is refused with its id, and one below it is accepted", async () => {
  const { admin, join, create, jobOf, idsOf } = await startPlane();
  const request = (bytes: number) =>
    JSON.stringify({ jsonrpc: "2.0", id: "big", method: "job_create", params: { ...JOB, prompt: "x".repeat(bytes) } });
  expect(await admin.raw("job_create", request(8 * MB))).toMatchObject({ id: "big", refusal: { code: -32602 } });
  expect(await admin.raw("job_create", `{${"x".repeat(8 * MB)}`)).toMatchObject({ id: null, refusal: { code: -32602 } });
  expect(await admin.raw("job_create", request(8 * MB - 1000))).toMatchObject({ kind: "result" });
  expect((await admin.call("job_list", {})).items).toHaveLength(1);

  const worker = await join();
  const job = await create({ ...JOB, priority: 100 });
  const [grant] = await worker.claim({ slots: 1 });
  if (!grant) throw new Error("expected a lease");
  const finish = (bytes: number) => {
    const params = { ...idsOf(grant), result: { ...FAILED, summary: "x".repeat(bytes) } };
    return worker.socket.raw("job_finished", JSON.stringify({ jsonrpc: "2.0", id: "big", method: "job_finished", params }));
  };
  expect(await finish(8 * MB)).toMatchObject({ id: "big", refusal: { code: -32602 } });
  expect((await jobOf(job)).status).toBe("leased");
  expect(await finish(8 * MB - 1000)).toMatchObject({ kind: "result" });
});

test("registration stores what the worker states, and ends with worker_unsubscribe or the socket", async () => {
  const { addWorker, connect, summaryOf } = await startPlane();
  const account = await addWorker();
  const unknown = { active: false, version: null, tags: null, capacity: null, jobs: [] };
  expect(await summaryOf(account)).toEqual({ id: account.id, host: "host", ...unknown });

  const socket = await connect(account.token);
  expect((await summaryOf(account)).active).toBe(false);
  const subscription = await socket.call("worker_subscribe", SUBSCRIBE);
  expect(await summaryOf(account)).toEqual({ id: account.id, host: "host", active: true, ...SUBSCRIBE, jobs: [] });

  expect(await socket.call("worker_unsubscribe", { subscription: subscriptionId("other") })).toBe(false);
  expect((await summaryOf(account)).active).toBe(true);
  expect(await socket.call("worker_unsubscribe", { subscription })).toBe(true);
  expect(await summaryOf(account)).toMatchObject({ active: false, ...SUBSCRIBE });
  await refused(socket.call("lease_acquire", CLAIM), -32003);
  expect(await socket.call("worker_unsubscribe", { subscription })).toBe(false);

  await socket.call("worker_subscribe", SUBSCRIBE);
  expect(await socket.call("lease_acquire", CLAIM)).toMatchObject({ leases: [] });
  socket.close();
  expect(await summaryOf(account)).toMatchObject({ active: false });
});

test("every call of an unregistered worker is not_connected, after its content is checked", async () => {
  const { addWorker, connect, newKey, newExecutionId, newLeaseId } = await startPlane();
  const socket = await connect((await addWorker()).token);
  const ids = { key: newKey(), execution_id: newExecutionId(), lease_id: newLeaseId() };
  await refused(socket.call("lease_acquire", CLAIM), -32003);
  await refused(socket.call("lease_acquire", { ...CLAIM, slots: 2 }), -32602);
  await refused(socket.call("lease_renew", { lease_ids: [ids.lease_id] }), -32003);
  await refused(socket.call("job_publishing", ids), -32003);
  await refused(socket.call("job_finished", { ...ids, result: FAILED }), -32003);
  const noTags =
    '{"jsonrpc":"2.0","id":1,"method":"lease_acquire","params":{"tags":{"os":"linux"},"capacity":1,"slots":1,"execution_ids":[]}}';
  expect(await socket.raw("lease_acquire", noTags)).toMatchObject({ refusal: { code: -32602 } });
});

test("a newer registration closes the older socket only", async () => {
  const { join, summaryOf } = await startPlane();
  const older = await join();
  const neighbour = await join();
  const newer = await join(TAGS, older);
  expect(older.socket.closed).toEqual({ code: 4001, reason: "superseded" });
  expect([newer.socket.closed, neighbour.socket.closed]).toEqual([null, null]);
  expect(await newer.claim()).toEqual([]);
  expect(await neighbour.claim()).toEqual([]);
  expect((await summaryOf(newer)).active).toBe(true);
});

test("what a superseded socket still sends is dropped, and its late close leaves the newer one registered", async () => {
  const { join, create, jobOf, summaryOf, time } = await startPlane();
  const older = await join();
  const newer = await join({ ...TAGS, os: "macos" }, older);
  const job = await create();
  await time.settle();
  expect([older.socket.notifications.length, newer.socket.notifications.length]).toEqual([0, 1]);
  expect(await rejection(older.socket.call("lease_acquire", CLAIM))).toMatchObject({ message: "dropped" });
  expect(await rejection(older.socket.call("worker_subscribe", SUBSCRIBE))).toMatchObject({ message: "dropped" });
  expect((await jobOf(job)).status).toBe("queued");
  expect(await summaryOf(newer)).toMatchObject({ active: true, version: "1", tags: { os: "macos" } });

  older.socket.close();
  expect((await summaryOf(newer)).active).toBe(true);
  expect(await newer.claim()).toHaveLength(1);
});

test("a registration that is not stored leaves the older socket registered, and what it stated", async () => {
  const { join, connect, state, summaryOf, messages } = await startPlane();
  const worker = await join();
  const socket = await connect(worker.token);
  state.failNextCommit(new Error("the disk is full"));
  await refused(socket.call("worker_subscribe", SUBSCRIBE), -32603);
  expect(messages.entries).toMatchObject([{ level: "warning", error: { message: "the disk is full" } }]);
  expect(worker.socket.closed).toBeNull();
  expect(await worker.claim()).toEqual([]);
  expect(await summaryOf(worker)).toMatchObject({ active: true, version: "1" });
  await refused(socket.call("lease_acquire", CLAIM), -32003);
});

test("a socket that has closed before its registration is decided does not take the place of another one", async () => {
  const { join, connect, summaryOf } = await startPlane();
  const worker = await join();
  const late = await connect(worker.token);
  late.close();
  await refused(late.call("worker_subscribe", SUBSCRIBE), -32003);
  expect(worker.socket.closed).toBeNull();
  expect(await summaryOf(worker)).toMatchObject({ active: true, version: "1" });
  expect(await worker.claim()).toEqual([]);
});

test("who has gone before a notification is sent does not get it", async () => {
  const { create, join, time } = await startPlane();
  const [gone, present] = [await join(), await join()];
  await create();
  gone.socket.close();
  await time.settle();
  expect(gone.socket.notifications).toEqual([]);
  expect(present.socket.notifications).toMatchObject([{ result: { type: "job_available" } }]);
});

test("a socket that is superseded while it waits for an answer does not get it", async () => {
  const { create, join, storage, upload, time, idsOf } = await startPlane();
  const worker = await join();
  await create();
  const grant = await worker.claimOne();
  await worker.start(grant);
  await upload(grant.checkpoint_upload);
  const lookup = Promise.withResolvers<null>();
  storage.lookupGate = lookup.promise;
  const request = { jsonrpc: "2.0", id: 1, method: "job_publishing", params: idsOf(grant) };
  const answer = worker.socket.session.receive(JSON.stringify(request));
  await time.settle();
  expect(storage.lookups).toEqual([grant.execution_id]);
  await join(worker.tags, worker);
  lookup.resolve(null);
  expect(await answer).toBeNull();
});

test("what the clients of a plane make up stays different when another plane starts", async () => {
  const one = await startPlane();
  const createWith = async ({ admin, newKey }: Pick<typeof one, "admin" | "newKey">) =>
    (await admin.call("job_create", { ...JOB, key: newKey() })).job_id;
  const first = await createWith(one);
  const other = await startPlane();
  await createWith(other);
  // With a key that was used before, this would be the first job again.
  expect(await createWith(one)).not.toBe(first);
  expect((await one.admin.call("job_list", {})).items).toHaveLength(2);
  expect((await other.admin.call("job_list", {})).items).toHaveLength(1);
});

test("subscribing again on one socket replaces its subscription without closing it", async () => {
  const { connect, addWorker, summaryOf, create, time } = await startPlane();
  const account = await addWorker();
  const socket = await connect(account.token);
  const first = await socket.call("worker_subscribe", SUBSCRIBE);
  const updated = { ...SUBSCRIBE, capacity: 4, version: "3" };
  const second = await socket.call("worker_subscribe", updated);
  expect(second).not.toBe(first);
  expect(socket.closed).toBeNull();
  expect(await socket.call("worker_unsubscribe", { subscription: first })).toBe(false);
  expect(await summaryOf(account)).toMatchObject({ ...updated, active: true });
  await create();
  await time.settle();
  expect(socket.notifications.map((n) => n.subscription)).toEqual([second]);
  expect(await socket.call("worker_unsubscribe", { subscription: second })).toBe(true);
  expect((await summaryOf(account)).active).toBe(false);
});
