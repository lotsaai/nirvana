import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { connect as connectTcp } from "node:net";
import { gitRef, idempotencyKey, pullRequestUrl, subscriptionId } from "@nirvana/wire";
import type { JobStartedParams, LeaseGrant, WorkerResultInputWire } from "@nirvana/wire";
import { FakeControlPlane } from "../src/fake-control-plane.ts";
import { FakeObjectStore } from "../src/fake-object-store.ts";
import { SocketClient, SocketClosed } from "../src/socket-client.ts";
import {
  BRANCH,
  COMMIT,
  newExecutionId,
  newGrant,
  newLeaseId,
  newWorkerId,
  rejection,
  scratchEvidence,
  TAGS,
  useCleanup,
} from "./helpers.ts";

const defer = useCleanup();
const SUBSCRIBE = { version: "1", capacity: 1, tags: TAGS };
const ACQUIRE = { tags: TAGS, capacity: 1, slots: 1, execution_ids: [] };

const FAILED: WorkerResultInputWire = { reason: "failed", summary: "No", usage: { input_tokens: 0, output_tokens: 0 } };
const COMPLETED: WorkerResultInputWire = { ...FAILED, reason: "completed" };
const CANCELLED: WorkerResultInputWire = { ...FAILED, reason: "cancelled" };
const ASKING: WorkerResultInputWire = { ...FAILED, reason: "input_required", question: { id: "q", text: "Which?" } };
const refusedWith = (code: number) => ({ refusal: { code } });
const newKey = () => idempotencyKey(crypto.randomUUID());
const idsOf = ({ execution_id, lease_id }: LeaseGrant) => ({ key: newKey(), execution_id, lease_id });
const startOf = (grant: LeaseGrant): JobStartedParams => ({
  ...idsOf(grant),
  agent: "claude",
  agent_session_id: "s",
  workspace: { driver: "jj", path: "/w", branch: BRANCH, repoPath: "/r", baseSha: COMMIT, baseRef: gitRef("main") },
});

function start(options: { store?: FakeObjectStore } = {}) {
  const evidence = scratchEvidence(defer);
  const worker = { id: newWorkerId(), token: "one" };
  const other = { id: newWorkerId(), token: "two" };
  const plane = new FakeControlPlane({ worker, otherWorkers: [other], evidence, ...options });
  defer(() => plane.goOffline());
  const connect = async (token: string | null = worker.token) => {
    const client = await SocketClient.open({ url: plane.url, token, evidence, label: "worker", callTimeoutMs: 1000 });
    defer(() => client.close());
    return client;
  };
  const subscribed = async (token?: string) => {
    const client = await connect(token);
    const subscription = await client.call("worker_subscribe", SUBSCRIBE);
    return { client, subscription };
  };
  /** A subscribed client of a worker that has been granted this many leases. */
  const holding = async (count: number, token?: string) => {
    const { client } = await subscribed(token);
    const grants = Array.from({ length: count }, newGrant);
    plane.answerNext("lease_acquire", { kind: "result", result: { lease_ttl: 30, notify_interval: 5, leases: grants } });
    await client.call("lease_acquire", { ...ACQUIRE, capacity: count, slots: count });
    return { client, grants };
  };
  return { plane, other, connect, subscribed, holding };
}

test("an idle worker connects, is notified and gets no lease", async () => {
  const { plane, subscribed } = start();
  const { client, subscription } = await subscribed();
  expect(await plane.waitForSubscription()).toBe(subscription);
  plane.notify("job_available");
  expect(await client.waitForNotification("job_available")).toMatchObject({ subscription });
  expect(await client.call("lease_acquire", ACQUIRE)).toEqual({ lease_ttl: 30, notify_interval: 5, leases: [] });
  expect(await plane.waitForCall("worker_subscribe")).toMatchObject({ params: SUBSCRIBE, isRegistered: false });
  expect(plane.calls.map(({ method }) => method)).toEqual(["worker_subscribe", "lease_acquire"]);
  expect(plane.invalidFrames).toEqual([]);
});

test.each([null, "wrong"])("the upgrade with token %p is refused", async (token) => {
  const { connect } = start();
  expect(await rejection(connect(token))).toMatchObject({ status: 401, refusal: { code: -32000 } });
});

test("every worker call without a subscription is not connected, except worker_unsubscribe", async () => {
  const { connect, subscribed } = start();
  const client = await connect();
  const key = idempotencyKey(crypto.randomUUID());
  const ids = { key, execution_id: newExecutionId(), lease_id: newLeaseId() };
  const refused = { refusal: { code: -32003 } };
  expect(await rejection(client.call("lease_acquire", ACQUIRE))).toMatchObject(refused);
  expect(await rejection(client.call("lease_renew", { lease_ids: [ids.lease_id] }))).toMatchObject(refused);
  expect(await rejection(client.call("job_publishing", ids))).toMatchObject(refused);
  expect(await client.call("worker_unsubscribe", { subscription: subscriptionId("none") })).toBe(false);

  const { client: active, subscription } = await subscribed();
  expect(await active.call("worker_unsubscribe", { subscription: subscriptionId("other") })).toBe(false);
  await active.call("lease_acquire", ACQUIRE);
  expect(await active.call("worker_unsubscribe", { subscription })).toBe(true);
  expect(await rejection(active.call("lease_acquire", ACQUIRE))).toMatchObject(refused);
  expect(await active.call("worker_unsubscribe", { subscription })).toBe(false);
});

test("invalid frames are refused and recorded", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const frames = [
    ["{", -32700],
    ["[]", -32600],
    ['{"jsonrpc":"2.0","id":1,"method":"lease_steal","params":{}}', -32601],
    ['{"jsonrpc":"2.0","id":2,"method":"lease_renew","params":{"lease_ids":[],"x":1}}', -32602],
  ] as const;
  for (const [frame, code] of frames) {
    expect(await client.raw("lease_renew", frame)).toMatchObject({ kind: "refusal", refusal: { code } });
  }
  expect(plane.invalidFrames).toEqual(frames.map(([frame]) => frame));
  expect(plane.calls).toHaveLength(1);
});

test("answers are used in order, then the default again", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const grant = newGrant();
  plane.answerNext("lease_acquire", { kind: "refusal", code: -32603 });
  plane.answerNext("lease_acquire", { kind: "result", result: { lease_ttl: 1, notify_interval: 1, leases: [grant] } });
  plane.answerNext("lease_acquire", {
    kind: "handler",
    handle: ({ slots }) => ({ lease_ttl: slots, notify_interval: 1, leases: [] }),
  });
  expect(await rejection(client.call("lease_acquire", ACQUIRE))).toMatchObject({ refusal: { code: -32603 } });
  expect(await client.call("lease_acquire", ACQUIRE)).toMatchObject({ leases: [grant] });
  expect(await client.call("lease_acquire", { ...ACQUIRE, capacity: 9, slots: 9 })).toMatchObject({ lease_ttl: 9 });
  expect(await client.call("lease_acquire", ACQUIRE)).toMatchObject({ lease_ttl: 30, leases: [] });
  plane.answerAlways("lease_acquire", () => ({ lease_ttl: 2, notify_interval: 1, leases: [] }));
  await client.call("lease_acquire", ACQUIRE);
  expect(await client.call("lease_acquire", ACQUIRE)).toMatchObject({ lease_ttl: 2 });
});

test("a lease is renewed with a URL that works, until its job has finished", async () => {
  const store = new FakeObjectStore();
  defer(() => store.stop());
  const { plane, subscribed } = start({ store });
  const { client } = await subscribed();
  const grant = newGrant();
  plane.answerNext("lease_acquire", { kind: "result", result: { lease_ttl: 1, notify_interval: 1, leases: [grant] } });
  await client.call("lease_acquire", ACQUIRE);

  const { leases } = await client.call("lease_renew", { lease_ids: [grant.lease_id] });
  expect(leases).toMatchObject([{ lease_id: grant.lease_id, status: "active" }]);
  const url = leases[0]?.checkpoint_upload?.url ?? "";
  const headers = { "Content-Type": "application/zstd" };
  expect((await fetch(url, { method: "PUT", body: new Uint8Array([1]), headers })).status).toBe(200);
  expect(store.has(grant.execution_id)).toBe(true);

  const unknown = client.call("lease_renew", { lease_ids: [grant.lease_id, newLeaseId()] });
  expect(await rejection(unknown)).toMatchObject({ refusal: { code: -32005 } });
  await client.call("job_finished", { ...idsOf(grant), result: FAILED });
  expect(await client.call("lease_renew", { lease_ids: [grant.lease_id] })).toEqual({
    leases: [{ lease_id: grant.lease_id, status: "stale" }],
  });
});

test("a claim for more slots than the capacity is refused, whatever the test answers", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const grant = newGrant();
  plane.answerNext("lease_acquire", { kind: "result", result: { lease_ttl: 1, notify_interval: 1, leases: [grant] } });
  expect(await rejection(client.call("lease_acquire", { ...ACQUIRE, slots: 2 }))).toMatchObject(refusedWith(-32602));
  // The refused claim has used up no answer.
  expect(await client.call("lease_acquire", { ...ACQUIRE, capacity: 2, slots: 2 })).toMatchObject({ leases: [grant] });
});

test("a worker cannot renew the lease of another worker, alone or in a batch", async () => {
  const { other, holding } = start();
  const { client, grants } = await holding(1);
  const { client: neighbour, grants: foreign } = await holding(1, other.token);
  const [own, theirs] = [grants, foreign].map((leases) => leases.map(({ lease_id }) => lease_id));
  const refused = { refusal: { code: -32005 } };
  expect(await rejection(client.call("lease_renew", { lease_ids: theirs ?? [] }))).toMatchObject(refused);
  expect(await rejection(client.call("lease_renew", { lease_ids: [...(own ?? []), ...(theirs ?? [])] }))).toMatchObject(refused);
  expect(await client.call("lease_renew", { lease_ids: own ?? [] })).toMatchObject({ leases: [{ status: "active" }] });
  expect(await neighbour.call("lease_renew", { lease_ids: theirs ?? [] })).toMatchObject({ leases: [{ status: "active" }] });
});

test("job_publishing needs a start of its own execution that was accepted", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(2);
  const refused = { refusal: { code: -32004 } };
  for (const grant of grants) {
    expect(await rejection(client.call("job_publishing", idsOf(grant)))).toMatchObject(refused);
    plane.answerNext("job_started", { kind: "refusal", code: -32603 });
    await rejection(client.call("job_started", startOf(grant)));
    expect(await rejection(client.call("job_publishing", idsOf(grant)))).toMatchObject(refused);
    // What the test answers counts as well.
    plane.answerNext("job_started", { kind: "result", result: { status: "cancelling" } });
    await client.call("job_started", startOf(grant));
    expect(await client.call("job_publishing", idsOf(grant))).toEqual({});
  }
});

test("job_publishing needs the checkpoint when there is a store, whatever the test answers", async () => {
  const store = new FakeObjectStore();
  defer(() => store.stop());
  const { plane, holding } = start({ store });
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    await client.call("job_started", startOf(grant));
    plane.answerNext("job_publishing", { kind: "result", result: {} });
    expect(await rejection(client.call("job_publishing", idsOf(grant)))).toMatchObject(refusedWith(-32004));
    store.put(grant.execution_id, new Uint8Array([1]));
    expect(await client.call("job_publishing", idsOf(grant))).toEqual({});
  }
});

/** Success for every report, to show that it does not silence a refusal of the protocol. */
function answerReports(plane: FakeControlPlane): void {
  plane.answerNext("job_started", { kind: "result", result: { status: "ok" } });
  plane.answerNext("job_publishing", { kind: "handler", handle: () => ({}) });
  plane.answerNext("job_finished", { kind: "result", result: {} });
}

test("a report about the execution of another worker is refused", async () => {
  const { plane, other, holding, subscribed } = start();
  const { grants } = await holding(1);
  const { client: neighbour } = await subscribed(other.token);
  answerReports(plane);
  for (const grant of grants) {
    expect(await rejection(neighbour.call("job_started", startOf(grant)))).toMatchObject(refusedWith(-32005));
    expect(await rejection(neighbour.call("job_publishing", idsOf(grant)))).toMatchObject(refusedWith(-32005));
    expect(await rejection(neighbour.call("job_finished", { ...idsOf(grant), result: FAILED }))).toMatchObject(refusedWith(-32005));
  }
});

test("a report that pairs an execution with another lease is refused", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(2);
  answerReports(plane);
  for (const [index, grant] of grants.entries()) {
    // One lease of the same worker, and one that nobody has.
    for (const lease_id of [grants[1 - index]?.lease_id ?? newLeaseId(), newLeaseId()]) {
      expect(await rejection(client.call("job_started", { ...startOf(grant), lease_id }))).toMatchObject(refusedWith(-32005));
      expect(await rejection(client.call("job_publishing", { ...idsOf(grant), lease_id }))).toMatchObject(refusedWith(-32005));
      const finish = { ...idsOf(grant), lease_id, result: FAILED };
      expect(await rejection(client.call("job_finished", finish))).toMatchObject(refusedWith(-32005));
    }
  }
});

test("a result needs the phase that allows it", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const finish = (result: WorkerResultInputWire) => client.call("job_finished", { ...idsOf(grant), result });
    plane.answerNext("job_finished", { kind: "result", result: {} });
    for (const result of [COMPLETED, ASKING, CANCELLED]) expect(await rejection(finish(result))).toMatchObject(refusedWith(-32004));
    await client.call("job_started", startOf(grant));
    for (const result of [COMPLETED, ASKING, CANCELLED]) expect(await rejection(finish(result))).toMatchObject(refusedWith(-32004));
    await client.call("job_publishing", idsOf(grant));
    expect(await rejection(finish(CANCELLED))).toMatchObject(refusedWith(-32004));
    expect(await finish(COMPLETED)).toEqual({});
  }
});

test.each(["lease_renew", "job_started"] as const)("cancelled is accepted after %s has answered cancelling", async (method) => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const { lease_id, expires_at, checkpoint_upload } = grant;
    if (method === "job_started") {
      plane.answerNext(method, { kind: "result", result: { status: "cancelling" } });
      await client.call(method, startOf(grant));
    } else {
      const leases = [{ lease_id, status: "cancelling", expires_at, checkpoint_upload }] as const;
      plane.answerNext(method, { kind: "result", result: { leases } });
      await client.call(method, { lease_ids: [lease_id] });
    }
    expect(await client.call("lease_renew", { lease_ids: [lease_id] })).toMatchObject({ leases: [{ status: "cancelling" }] });
    expect(await rejection(client.call("job_finished", { ...idsOf(grant), result: COMPLETED }))).toMatchObject(refusedWith(-32004));
    expect(await client.call("job_finished", { ...idsOf(grant), result: CANCELLED })).toEqual({});
  }
});

test("a repeated report is answered again for its key only", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const started = startOf(grant);
    const publishing = idsOf(grant);
    await client.call("job_started", started);
    expect(await client.call("job_started", started)).toEqual({ status: "ok" });
    answerReports(plane);
    expect(await rejection(client.call("job_started", { ...started, key: newKey() }))).toMatchObject(refusedWith(-32602));
    await client.call("job_publishing", publishing);
    expect(await client.call("job_publishing", publishing)).toEqual({});
    expect(await rejection(client.call("job_publishing", { ...publishing, key: newKey() }))).toMatchObject(refusedWith(-32602));
    expect(await rejection(client.call("job_started", { ...started, key: newKey() }))).toMatchObject(refusedWith(-32602));
  }
});

test("a retry can lose its answer too", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const finish of grants.map((grant) => ({ ...idsOf(grant), result: FAILED }))) {
    plane.answerNext("job_finished", { kind: "default", delivery: "lost" });
    plane.answerNext("job_finished", { kind: "refusal", code: -32603 });
    expect((await rejection(client.call("job_finished", finish))).message).toContain("no response");
    expect(await rejection(client.call("job_finished", finish))).toMatchObject(refusedWith(-32603));
    expect(await client.call("job_finished", finish)).toEqual({});
  }
});

test("after the settlement every start and publication is stale, also a repeated one", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const started = startOf(grant);
    await client.call("job_started", started);
    await client.call("job_finished", { ...idsOf(grant), result: FAILED });
    answerReports(plane);
    for (const params of [started, startOf(grant)]) {
      expect(await rejection(client.call("job_started", params))).toMatchObject(refusedWith(-32001));
    }
    expect(await rejection(client.call("job_publishing", idsOf(grant)))).toMatchObject(refusedWith(-32001));
  }
});

test("a lease that a renewal has called stale takes no report", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const { lease_id } = grant;
    plane.answerNext("lease_renew", { kind: "result", result: { leases: [{ lease_id, status: "stale" }] } });
    await client.call("lease_renew", { lease_ids: [lease_id] });
    expect(await rejection(client.call("job_finished", { ...idsOf(grant), result: FAILED }))).toMatchObject(refusedWith(-32001));
  }
});

test("a takeover starts in publishing: it only finishes, and cannot be cancelled", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const { job, lease_id, execution_id, expires_at, checkpoint_upload } = newGrant();
  const publishing = { work_execution_id: newExecutionId(), branch: BRANCH, checkpoint_download: checkpoint_upload };
  const grant: LeaseGrant = {
    lease_id,
    execution_id,
    expires_at,
    checkpoint_upload,
    job: { ...job, status: "publishing" },
    publishing,
  };
  plane.answerNext("lease_acquire", { kind: "result", result: { lease_ttl: 30, notify_interval: 5, leases: [grant] } });
  await client.call("lease_acquire", ACQUIRE);
  expect(await rejection(client.call("job_started", startOf(grant)))).toMatchObject(refusedWith(-32004));
  expect(await rejection(client.call("job_publishing", idsOf(grant)))).toMatchObject(refusedWith(-32004));
  const leases = [{ lease_id, status: "cancelling", expires_at, checkpoint_upload }] as const;
  plane.answerNext("lease_renew", { kind: "result", result: { leases } });
  await client.call("lease_renew", { lease_ids: [lease_id] });
  expect(await rejection(client.call("job_finished", { ...idsOf(grant), result: CANCELLED }))).toMatchObject(refusedWith(-32004));
  expect(await client.call("job_finished", { ...idsOf(grant), result: COMPLETED })).toEqual({});
});

test.each(["after", "handler"] as const)("a report that is held (%s) is checked again when it goes on", async (how) => {
  const { plane, holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const gate = Promise.withResolvers<undefined>();
    const handle = async () => {
      await gate.promise;
      return { status: "ok" } as const;
    };
    plane.answerNext("job_started", how === "after" ? { kind: "default", after: gate.promise } : { kind: "handler", handle });
    const held = rejection(client.call("job_started", startOf(grant)));
    await plane.waitForCall("job_started");
    await client.call("job_finished", { ...idsOf(grant), result: FAILED });
    gate.resolve(undefined);
    expect(await held).toMatchObject(refusedWith(-32001));
  }
});

const contradictions: [string, WorkerResultInputWire][] = [
  ["a commit without a PR", { ...FAILED, reason: "completed", commit: COMMIT }],
  ["a failure with a PR", { ...FAILED, pr: pullRequestUrl("https://forge.test/pr/1") }],
  ["input_required without a question", { ...FAILED, reason: "input_required" }],
  ["a failure with a question", { ...FAILED, question: { id: "q", text: "Which?" } }],
];

test.each(contradictions)("job_finished with %s is refused, and settles nothing", async (_name, result) => {
  const { holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const ids = idsOf(grant);
    const refused = { refusal: { code: -32602 } };
    expect(await rejection(client.call("job_finished", { ...ids, result }))).toMatchObject(refused);
    // Not a replay: the refused finish has not been recorded.
    expect(await rejection(client.call("job_finished", { ...ids, result }))).toMatchObject(refused);
    expect(await client.call("lease_renew", { lease_ids: [grant.lease_id] })).toMatchObject({ leases: [{ status: "active" }] });
    expect(await client.call("job_finished", { ...idsOf(grant), result: FAILED })).toEqual({});
  }
});

test("a finish is answered again for its key only, before its result is looked at", async () => {
  const { plane, holding } = start();
  const { client, grants } = await holding(2);
  const refused = { refusal: { code: -32602 } };
  for (const [index, grant] of grants.entries()) {
    const finish = { ...idsOf(grant), result: FAILED };
    if (index === 1) plane.answerNext("job_finished", { kind: "result", result: {} });
    expect(await client.call("job_finished", finish)).toEqual({});
    expect(await client.call("job_finished", finish)).toEqual({});
    expect(await client.call("job_finished", { ...finish, result: { ...FAILED, commit: COMMIT } })).toEqual({});
    expect(await rejection(client.call("job_finished", { ...finish, key: newKey() }))).toMatchObject(refused);
    expect(await client.call("job_finished", finish)).toEqual({});
  }
});

test("of two finishes that are sent at once with different keys, the second is refused", async () => {
  const { holding } = start();
  const { client, grants } = await holding(1);
  for (const grant of grants) {
    const first = client.call("job_finished", { ...idsOf(grant), result: FAILED });
    const second = rejection(client.call("job_finished", { ...idsOf(grant), result: FAILED }));
    expect(await first).toEqual({});
    expect(await second).toMatchObject({ refusal: { code: -32602 } });
  }
});

test("a held answer comes when the test releases it, and other calls overtake it", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const gate = Promise.withResolvers<undefined>();
  plane.answerNext("lease_acquire", { kind: "default", after: gate.promise });
  let isAnswered = false;
  const held = client.call("lease_acquire", ACQUIRE).then(() => (isAnswered = true));
  await plane.waitForCall("lease_acquire");
  await client.call("lease_renew", { lease_ids: [] }).catch(() => {});
  await client.call("lease_acquire", ACQUIRE);
  expect(isAnswered).toBe(false);
  gate.resolve(undefined);
  expect(await held).toBe(true);
});

test("a lost answer still has its effect", async () => {
  const { plane, connect } = start();
  const client = await connect();
  plane.answerNext("worker_subscribe", { kind: "default", delivery: "lost" });
  expect((await rejection(client.call("worker_subscribe", SUBSCRIBE))).message).toContain("no response");
  await client.call("lease_acquire", ACQUIRE);
});

test.each(["lost", "drop"] as const)("a subscription whose answer is not delivered (%s) is not waited for", async (delivery) => {
  const { plane, connect, subscribed } = start();
  const client = await connect();
  plane.answerNext("worker_subscribe", { kind: "default", delivery });
  await rejection(client.call("worker_subscribe", SUBSCRIBE));
  expect((await rejection(plane.waitForSubscription({ timeoutMs: 10 }))).message).toContain("no subscription");
  const { subscription } = await subscribed();
  expect(await plane.waitForSubscription()).toBe(subscription);
});

test("the socket can be dropped before or after the call is handled", async () => {
  const { plane, subscribed, holding } = start();
  const { client: first, grants } = await holding(1);
  const handled: number[] = [];
  const handle = () => {
    handled.push(1);
    return { status: "ok" } as const;
  };
  plane.answerAlways("job_started", handle);
  plane.answerNext("job_started", { kind: "drop_unhandled" });
  plane.answerNext("job_started", { kind: "default", delivery: "drop" });
  for (const params of grants.map(startOf)) {
    expect(await rejection(first.call("job_started", params))).toBeInstanceOf(SocketClosed);
    expect(handled).toHaveLength(0);
    const { client: second } = await subscribed();
    expect(await rejection(second.call("job_started", params))).toBeInstanceOf(SocketClosed);
    expect(handled).toHaveLength(1);
    expect((await plane.waitForCall("job_started", { nth: 2 })).params.key).toBe(params.key);
    // The call was handled, so its retry is answered without being handled again.
    const { client: third } = await subscribed();
    expect(await third.call("job_started", params)).toEqual({ status: "ok" });
    expect(handled).toHaveLength(1);
  }
});

test("a newer subscription closes the older socket of the same worker only", async () => {
  const { plane, other, subscribed } = start();
  const { client: older } = await subscribed();
  const { client: neighbour } = await subscribed(other.token);
  const { client: newer } = await subscribed();
  expect(await older.closed).toEqual({ code: 4001, reason: "superseded" });
  plane.notify("cancel");
  await newer.waitForNotification("cancel");
  await neighbour.call("lease_acquire", ACQUIRE);
  plane.notify("job_available", other.id);
  await neighbour.waitForNotification("job_available");
  expect(newer.notifications).toHaveLength(1);
});

/** A WebSocket text frame of a client, with a mask of zeros. */
function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const length = Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 255, 0, 0, 0, 0]);
  return Buffer.concat([length, payload]);
}

test("what a superseded socket still sends is dropped, and its late close changes nothing", async () => {
  const { plane, subscribed } = start();
  // This client does not answer the close, so its socket stays open.
  const socket = connectTcp(Number(new URL(plane.url).port), "127.0.0.1");
  defer(() => void socket.destroy());
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  const key = randomBytes(16).toString("base64");
  socket.write(
    `GET /rpc HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer one\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`,
  );
  const until = async (text: string) => {
    const deadline = Date.now() + 5000;
    while (!Buffer.concat(received).includes(text)) {
      if (Date.now() > deadline) throw new Error(`nothing with "${text}" arrived`);
      await Bun.sleep(2);
    }
  };
  await until("101 Switching");
  const params = JSON.stringify(SUBSCRIBE);
  socket.write(clientFrame(`{"jsonrpc":"2.0","id":1,"method":"worker_subscribe","params":${params}}`));
  await until('"result"');

  const { client } = await subscribed();
  await until("superseded");
  const calls = plane.calls.length;
  socket.write(clientFrame(`{"jsonrpc":"2.0","id":2,"method":"lease_acquire","params":${JSON.stringify(ACQUIRE)}}`));
  await client.call("lease_acquire", ACQUIRE);
  socket.destroy();
  await client.call("lease_acquire", ACQUIRE);
  expect(plane.calls.length).toBe(calls + 2);
  plane.notify("cancel");
  await client.waitForNotification("cancel");
});

test("a dropped socket ends the registration, and the worker can come back", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  plane.dropSocket();
  await client.closed;
  expect(() => plane.notify("cancel")).toThrow("is not connected");
  const { subscription } = await subscribed();
  expect(await plane.waitForSubscription({ nth: 2 })).toBe(subscription);
});

test("offline refuses connections, and online listens on the same port again", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const { url } = plane;
  await plane.goOffline();
  await client.closed;
  expect(await rejection(subscribed())).toBeInstanceOf(Error);
  plane.goOnline();
  expect(plane.url).toBe(url);
  await subscribed();
});

test("a ping is answered", async () => {
  const { plane } = start();
  const socket = new WebSocket(`${plane.url.replace("http", "ws")}/rpc`, { headers: { Authorization: "Bearer one" } });
  defer(() => socket.close());
  const { promise, resolve } = Promise.withResolvers<string>();
  socket.addEventListener("open", () => socket.ping());
  socket.addEventListener("pong", () => resolve("pong"));
  expect(await promise).toBe("pong");
});

test("a mistake of the test itself fails the waits and the stop", async () => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  plane.answerNext("lease_acquire", { kind: "result", result: { lease_ttl: 0.5, notify_interval: 1, leases: [] } });
  await rejection(client.call("lease_acquire", ACQUIRE));
  expect((await rejection(plane.waitForCall("job_started"))).message).toContain("result of lease_acquire");
  expect((await rejection(plane.stop())).message).toContain("result of lease_acquire");
});

test.each(["default", "refusal"] as const)("a promise of the test that rejects fails the stop (%s)", async (kind) => {
  const { plane, subscribed } = start();
  const { client } = await subscribed();
  const gate = Promise.withResolvers<undefined>();
  plane.answerNext("lease_acquire", kind === "default" ? { kind, after: gate.promise } : { kind, code: -32602, after: gate.promise });
  const call = rejection(client.call("lease_acquire", ACQUIRE));
  await plane.waitForCall("lease_acquire");
  gate.reject(new Error("the gate broke"));
  expect(await call).toMatchObject({ refusal: { code: -32603 } });
  expect((await rejection(plane.stop())).message).toBe("the gate broke");
});
