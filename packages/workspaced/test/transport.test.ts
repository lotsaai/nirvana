import { afterEach, expect, test } from "bun:test";
import { newId, type Json } from "@nirvana/protocol";
import type { SocketLike } from "../src/index.ts";
import { FakeCp } from "./fake-cp.ts";
import { logLine, makeDaemon, waitFor, type Daemon } from "./utils.ts";
import { must } from "../src/must.ts";

const eventCount = (f: { [key: string]: Json }): number => (Array.isArray(f.events) ? f.events.length : 0);
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
function start(o: Partial<Parameters<typeof makeDaemon>[0]> = {}, cp = new FakeCp()) {
  cleanup.push(() => cp.stop());
  const d = makeDaemon({ cpUrl: cp.url, ...o });
  cleanup.push(() => d.stop());
  return { cp, d };
}
const ready = (d: Daemon) => waitFor(() => d.transport.isReady(), "the transport to be ready");
const outboxCount = (d: Daemon, id: string) => d.outbox.count(id);
const sessionOf = (d: Daemon, id: string) => must(d.store.get(id), "the session");
/** The `i` payload field of each event the fake control plane stored for a session, in storage order. */
const stored = (cp: FakeCp, id: string) =>
  must(cp.events.get(id), "the session's events").map((e) =>
    e.payload !== null && typeof e.payload === "object" && !Array.isArray(e.payload) ? e.payload.i : null,
  );
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
/** A local session whose lease the server also reports as live. */
function live(cp: FakeCp, d: Daemon, over: Parameters<Daemon["seed"]>[0] = {}) {
  const s = d.seed(over);
  cp.leases.push({
    lease_id: s.leaseId,
    task_id: s.taskId,
    session_id: s.opened ? s.id : null,
    expires_at: Date.now() + 30_000,
    task: cp.taskSpec(s.taskId),
  });
  return s;
}

// ---- connection

test("hello carries the config and the live local sessions; no frame of the daemon fails the protocol's schemas", async () => {
  const { cp, d } = start({ config: { tags: ["gpu"], slots: 2 } });
  const a = d.seed({ state: "running" });
  d.seed({ state: "closed" }); // final sessions are not listed
  d.transport.start();
  await ready(d);
  const hello = must(
    cp.frames.find((f) => f.t === "hello"),
    "the hello frame",
  );
  expect(hello).toMatchObject({
    role: "worker",
    token: d.config.token,
    tags: ["gpu"],
    capacity: { slots: 2 },
    runners: ["claude"],
    sessions: [{ session_id: a.id, unacked: [] }],
  });
  expect(cp.invalid).toEqual([]);
});

test("a dropped connection is re-established, and the hello is sent again", async () => {
  const { cp, d } = start();
  d.transport.start();
  await ready(d);
  cp.dropConnections();
  await waitFor(() => cp.of("hello").length === 2 && d.transport.isReady(), "a second hello");
});

test("reconnects to a server that is not there yet, with backoff", async () => {
  const cp = new FakeCp();
  const port = cp.port;
  await cp.stop();
  let attempts = 0;
  const create = (url: string): SocketLike => {
    attempts++;
    return new WebSocket(url);
  };
  const d = makeDaemon({ cpUrl: `ws://127.0.0.1:${port}/ws`, createSocket: create });
  cleanup.push(() => d.stop());
  d.transport.start();
  await waitFor(() => attempts >= 3, "three failed attempts");
  const back = new FakeCp(port);
  cleanup.push(() => back.stop());
  await ready(d);
});

test("the no-frame watchdog reconnects when the server goes silent", async () => {
  const { cp, d } = start({ timing: { watchdogMs: 150, heartbeatMs: 30 } });
  d.transport.start();
  await ready(d);
  cp.mute = true; // connection stays open, nothing is answered
  await waitFor(() => cp.of("hello").length >= 2, "a reconnect after the silence");
  cp.mute = false;
  await ready(d);
});

test("a server that never sends hello_ok is given up on after the connect timeout", async () => {
  const cp = new FakeCp();
  cp.mute = true;
  cleanup.push(() => cp.stop());
  const d = makeDaemon({ cpUrl: cp.url, timing: { connectTimeoutMs: 100 } });
  cleanup.push(() => d.stop());
  d.transport.start();
  await waitFor(() => cp.of("hello").length >= 2, "a second attempt");
  expect(d.transport.isReady()).toBe(false);
});

// ---- offers, claims, journaling, adoption (#1) and decline (#11)

test("offer -> claim: the reply is journaled as `claimed` and the supervisor hook sees it once", async () => {
  const seen: string[] = [];
  const { cp, d } = start({ hooks: { onSession: (r) => void seen.push(r.id) } });
  d.transport.start();
  await ready(d);
  const taskId = newId();
  cp.offer(taskId);
  const row = await waitFor(() => d.store.forTask(taskId)[0], "the claimed session");
  expect(row).toMatchObject({ state: "claimed", opened: false, runner: "claude", taskId });
  expect(row.leaseId).toBe(must(cp.leases[0], "the first lease").lease_id);
  expect(row.dir).toBe(`${d.dir}/worker-w1/sessions/${row.id}`);
  expect(row.task).toMatchObject({ id: taskId, prompt: "p" });
  expect(seen).toEqual([row.id]);
});

test("#1 a claim reply lost before journaling is adopted from hello_ok.leases: one session row; a repeat reuses it; a lease with a CP session is not adopted", async () => {
  const seen: string[] = [];
  const { cp, d } = start({ hooks: { onSession: (r) => void seen.push(r.id) } });
  const taskId = newId();
  // the committed claim whose reply the daemon never saw
  const lease_id = newId();
  cp.leases = [{ lease_id, task_id: taskId, session_id: null, expires_at: Date.now() + 30_000, task: cp.taskSpec(taskId) }];
  d.transport.start();
  const row = await waitFor(() => d.store.byLease(lease_id), "the adopted session");
  expect(row).toMatchObject({ taskId, state: "claimed", opened: false });
  // every later hello_ok lists the same lease: still one row, one notification
  cp.dropConnections();
  await waitFor(() => cp.of("hello").length === 2 && d.transport.isReady(), "the second hello_ok");
  expect(d.store.all()).toHaveLength(1);
  expect(seen).toEqual([row.id]);
  // a lease whose session the CP already has, with no local row, can only come from a lost worker.db: not adopted
  const other = newId();
  cp.leases.push({ lease_id: other, task_id: newId(), session_id: newId(), expires_at: Date.now() + 30_000, task: cp.taskSpec(newId()) });
  cp.dropConnections();
  await waitFor(() => cp.of("hello").length === 3 && d.transport.isReady(), "the third hello_ok");
  expect(d.store.byLease(other)).toBeNull();
  expect(d.store.all()).toHaveLength(1);
  expect(d.logs.some((l) => l.includes("not adopting"))).toBe(true);
  expect(seen).toEqual([row.id]);
});

test("#1 a duplicate claim reply reuses the row (UNIQUE lease_id)", () => {
  const d = makeDaemon({ cpUrl: "ws://127.0.0.1:1/ws" });
  cleanup.push(() => d.stop());
  const lease = newId();
  const task = { id: newId(), runner: "claude" };
  const input = { leaseId: lease, taskId: task.id, task, runner: "claude" as const, dirFor: (id: string) => `/x/${id}` };
  const a = d.store.journalClaim(input);
  const b = d.store.journalClaim(input);
  expect(a.created).toBe(true);
  expect(b).toMatchObject({ created: false });
  expect(b.row.id).toBe(a.row.id);
  expect(d.store.all()).toHaveLength(1);
  // an adoption carrying a different session id for the same lease still reuses the row
  expect(d.store.journalClaim({ ...input, sessionId: newId() }).row.id).toBe(a.row.id);
});

test("#11 a task with a retained local session is declined, not claimed", async () => {
  const { cp, d } = start();
  const taskId = newId();
  d.seed({ taskId, state: "closed" });
  d.transport.start();
  await ready(d);
  cp.offer(taskId);
  const dec = await waitFor(() => cp.of("decline")[0], "a decline");
  expect(dec).toMatchObject({ task_id: taskId });
  expect(String(dec.reason)).toMatch(/workspace retained/u);
  expect(cp.of("claim")).toEqual([]);
  expect(d.store.forTask(taskId)).toHaveLength(1);
  // other tasks are still claimed
  const other = newId();
  cp.offer(other);
  await waitFor(() => d.store.forTask(other)[0], "the other task claimed");
  expect(cp.invalid).toEqual([]);
});

test("offers beyond the free slots are ignored; unsupported runners and missing tags are declined", async () => {
  const { cp, d } = start({ config: { slots: 1, tags: ["a"] } });
  d.transport.start();
  await ready(d);
  const first = newId();
  const second = newId();
  cp.offer(first);
  await waitFor(() => d.store.forTask(first)[0], "the first claim");
  cp.offer(second);
  const pi = newId();
  cp.offer(pi, { runner: "pi" });
  const tagged = newId();
  cp.offer(tagged, { required_tags: ["b"] });
  const declined = await waitFor(() => (cp.of("decline").length === 2 ? cp.of("decline") : null), "two declines");
  expect(declined.map((f) => f.task_id).sort()).toEqual([pi, tagged].sort());
  expect(cp.of("claim").map((f) => f.task_id)).toEqual([first]); // the second offer had no slot
});

test("a session whose result is queued still holds its slot, so every unresolved session fits the hello's id list", async () => {
  const { cp, d } = start({ config: { slots: 1 } });
  const done = live(cp, d, { state: "running", opened: true });
  cp.dropBatches = 1e9;
  d.outbox.enqueueResult(done.id, { status: "completed" });
  d.transport.start();
  await ready(d);
  const next = newId();
  cp.offer(next);
  const hbs = cp.of("heartbeat").length;
  await waitFor(() => cp.of("heartbeat").length > hbs + 2, "heartbeats");
  expect(cp.of("claim")).toEqual([]);
  expect(d.store.forTask(next)).toEqual([]);
});

// ---- session_open, pumping, stored ids

test("#6 pumping starts only after session_open succeeded; a refused open is never pumped", async () => {
  const { cp, d } = start();
  cp.holdOpen = true;
  const s = live(cp, d, { state: "spawning" });
  for (let i = 0; i < 3; i++) d.outbox.enqueue(s.id, "e", { i });
  d.transport.start();
  await ready(d);
  d.transport.kick(s.id);
  await waitFor(() => cp.of("session_open")[0], "session_open");
  d.transport.kick(s.id);
  // a later heartbeat proves the daemon had every chance to send events before it: it did not
  const hbs = cp.of("heartbeat").length;
  await waitFor(() => cp.of("heartbeat").length > hbs + 1, "later heartbeats");
  expect(cp.batches()).toEqual([]);
  cp.releaseOpens();
  await waitFor(() => outboxCount(d, s.id) === 0, "the events to be acked");
  expect(sessionOf(d, s.id).opened).toBe(true);
  const order = cp.frames.map((f) => f.t).filter((t) => t === "session_open" || t === "session_events");
  expect(order[0]).toBe("session_open");

  const bad = live(cp, d, { state: "running" });
  d.outbox.enqueue(bad.id, "e", {});
  cp.openFails = "conflict";
  d.transport.kick(bad.id);
  await waitFor(() => cp.of("session_open").length >= 2, "the refused open");
  await waitFor(() => cp.of("heartbeat").length > hbs + 6, "heartbeats after the refusal");
  expect(cp.batches(bad.id)).toEqual([]);
  expect(sessionOf(d, bad.id).opened).toBe(false);
  expect(cp.invalid).toEqual([]);
});

test("a session still preparing is not opened", async () => {
  const { cp, d } = start();
  const s = live(cp, d, { state: "preparing" });
  d.transport.start();
  await ready(d);
  d.transport.kick(s.id);
  const hbs = cp.of("heartbeat").length;
  await waitFor(() => cp.of("heartbeat").length > hbs + 2, "heartbeats");
  expect(cp.of("session_open")).toEqual([]);
});

test("hello_ok.stored is the truth: exactly the stored ids are deleted, and sending resumes with the rest in order", async () => {
  const { cp, d } = start();
  const s = live(cp, d, { state: "running", opened: true });
  const ids = Array.from({ length: 10 }, (_, k) => d.outbox.enqueue(s.id, "e", { i: k + 1 }));
  cp.known.add(s.id);
  cp.events.set(
    s.id,
    ids.slice(0, 6).map((id, k) => ({ id, type: "e", payload: { i: k + 1 } })),
  );
  cp.leases = [{ lease_id: s.leaseId, task_id: s.taskId, session_id: s.id, expires_at: Date.now() + 30_000, task: cp.taskSpec(s.taskId) }];
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "all events acked");
  expect(
    must(
      cp.frames.find((f) => f.t === "hello"),
      "the hello",
    ).sessions,
  ).toEqual([{ session_id: s.id, unacked: ids }]);
  const first = must(cp.batches(s.id)[0], "the first batch");
  expect(must((first.events as { id: string }[])[0], "the first event").id).toBe(must(ids[6], "the seventh id"));
  expect(stored(cp, s.id)).toEqual(range(10));
});

test("a lost ack: the resent events are skipped by the server and acked; each is stored once", async () => {
  const { cp, d } = start({ timing: { stallMs: 80 } });
  const s = live(cp, d, { state: "running", opened: true });
  for (let i = 1; i <= 3; i++) d.outbox.enqueue(s.id, "e", { i });
  cp.dropAcks = 1;
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "the resent events acked");
  expect(cp.batches(s.id).length).toBeGreaterThanOrEqual(2);
  expect(cp.batches(s.id)[1]?.events).toEqual(cp.batches(s.id)[0]?.events); // the same ids, sent again
  expect(stored(cp, s.id)).toEqual(range(3));
});

test("batching: at most 100 events and 512 KiB per frame, at most 500 in flight; every event arrives once, in order", async () => {
  const { cp, d } = start({ timing: { maxBatchBytes: 512 * 1024 } });
  const s = live(cp, d, { state: "running", opened: true });
  // 300 events of ~10 KiB: the byte limit (~50 per frame) bites before the 100-event limit
  for (let i = 1; i <= 300; i++) d.outbox.enqueue(s.id, "e", { i, pad: "p".repeat(10_000) });
  // 1,200 small ones for the count limit and the in-flight cap
  for (let i = 301; i <= 1500; i++) d.outbox.enqueue(s.id, "e", { i });
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "1500 events acked");
  const sizes = cp.batches(s.id).map((f) => JSON.stringify(f).length);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(512 * 1024 + 300);
  expect(Math.max(...cp.batches(s.id).map((f) => eventCount(f)))).toBeLessThanOrEqual(100);
  expect(stored(cp, s.id)).toEqual(range(1500));
  expect(cp.invalid).toEqual([]);
});

test("the in-flight cap holds back events while 500 are unacked", async () => {
  const { cp, d } = start({ timing: { maxInFlight: 250, stallMs: 60_000 } });
  const s = live(cp, d, { state: "running", opened: true });
  for (let i = 1; i <= 600; i++) d.outbox.enqueue(s.id, "e", { i });
  cp.dropBatches = 10_000; // nothing is ever acked
  d.transport.start();
  await ready(d);
  d.transport.kick(s.id);
  await waitFor(() => cp.batches(s.id).length >= 3, "batches");
  const hbs = cp.of("heartbeat").length;
  await waitFor(() => cp.of("heartbeat").length > hbs + 2, "heartbeats");
  const sent = cp.batches(s.id).reduce((n, f) => n + eventCount(f), 0);
  expect(sent).toBe(250);
});

test("#6 the stalled window: a batch the server swallowed (connection up, heartbeats answered) is resent after the stall timeout", async () => {
  const { cp, d } = start({ timing: { stallMs: 80 } });
  const s = live(cp, d, { state: "running", opened: true });
  for (let i = 1; i <= 450; i++) d.outbox.enqueue(s.id, "e", { i });
  cp.dropBatches = 1; // the first 100-event batch vanishes: later batches are stored after the ones that follow it
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "all 450 events acked despite the lost batch");
  expect([...stored(cp, s.id)].sort((a, b) => Number(a) - Number(b))).toEqual(range(450));
  expect(d.logs.some((l) => l.startsWith("stall:"))).toBe(true);
  expect(cp.of("hello")).toHaveLength(1); // no reconnect was needed
});

test("#6 a send that throws rewinds `sent` to `acked`; the events still arrive", async () => {
  let throws = 1;
  const create = (url: string): SocketLike => {
    const ws: SocketLike = new WebSocket(url);
    const real = ws.send.bind(ws);
    ws.send = (data: string) => {
      if (throws > 0 && data.includes('"session_events"')) {
        throws--;
        throw new Error("injected send failure");
      }
      return real(data);
    };
    return ws;
  };
  const { cp, d } = start({ createSocket: create });
  const s = live(cp, d, { state: "running", opened: true });
  for (let i = 1; i <= 250; i++) d.outbox.enqueue(s.id, "e", { i });
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "all events acked after a throwing send");
  expect(throws).toBe(0);
  expect(stored(cp, s.id)).toEqual(range(250));
});

test("#6 several batches in flight for a session the server lost: the later no_such_session nacks do not block the reopened session", async () => {
  const { cp, d } = start();
  const s = live(cp, d, { state: "running", opened: true });
  for (let i = 1; i <= 450; i++) d.outbox.enqueue(s.id, "e", { i }); // five batches go out back to back
  cp.forget.add(s.id);
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "all events acked after the reopen");
  expect(cp.of("session_open")).toHaveLength(1);
  expect(stored(cp, s.id)).toEqual(range(450));
  expect(d.logs.some((l) => l.includes("holding it"))).toBe(false);
});

test("events enqueued while connected are pumped at once, without waiting for a tick", async () => {
  const { cp, d } = start({ timing: { stallMs: 60_000 } });
  const s = live(cp, d, { state: "running", opened: true });
  d.transport.start();
  await ready(d);
  d.outbox.enqueue(s.id, "e", {});
  await waitFor(() => outboxCount(d, s.id) === 0, "the event to be acked");
  logLine(s.dir, "from-the-log", { x: 1 });
  d.tail.drain(s.id);
  await waitFor(() => outboxCount(d, s.id) === 0 && cp.events.get(s.id)?.length === 2, "the tailed event to be acked");
  expect(must(cp.events.get(s.id), "the session's events").map((e) => e.type)).toEqual(["e", "from-the-log"]);
});

// ---- renewal and terminal reconciliation (#7)

test("lease renewal: live sessions renew; one with a result queued does not", async () => {
  const { cp, d } = start();
  const live = d.seed({ state: "running", opened: true });
  const done = d.seed({ state: "running", opened: true });
  for (const s of [live, done])
    cp.leases.push({
      lease_id: s.leaseId,
      task_id: s.taskId,
      session_id: s.id,
      expires_at: Date.now() + 30_000,
      task: cp.taskSpec(s.taskId),
    });
  cp.dropBatches = 1e9; // keep the result unacked
  d.outbox.enqueueResult(done.id, { status: "completed" });
  d.transport.start();
  await waitFor(() => cp.of("lease_renew").filter((f) => f.lease_id === live.leaseId).length >= 4, "four renewals of the live session");
  expect(cp.of("lease_renew").filter((f) => f.lease_id === done.leaseId)).toEqual([]);
  expect(cp.of("lease_renew")[0]).toMatchObject({ task_id: live.taskId, lease_id: live.leaseId });
  expect(cp.invalid).toEqual([]);
});

test("every live lease is renewed right after hello_ok, not one interval later (a short TTL cannot lapse while connected)", async () => {
  const { cp, d } = start({ timing: { renewEveryMs: 100_000 } });
  cp.leaseTtlMs = 300;
  const s = live(cp, d, { state: "running", opened: true });
  const done = live(cp, d, { state: "running", opened: true });
  d.outbox.enqueueResult(done.id, { status: "completed" });
  d.transport.start();
  const first = await waitFor(() => cp.of("lease_renew")[0], "a renewal soon after hello_ok", 1500);
  expect(first).toMatchObject({ lease_id: s.leaseId });
  expect(cp.of("lease_renew").some((f) => f.lease_id === done.leaseId)).toBe(false);
});

test("#7 a stale-lease renew reply interrupts a session without a result: outbox dropped, the supervisor hook called", async () => {
  const hooked: [string, string][] = [];
  const { cp, d } = start({ hooks: { onInterrupt: (r, why) => void hooked.push([r.id, why]) } });
  const s = d.seed({ state: "running", opened: true });
  d.outbox.enqueue(s.id, "e", {});
  cp.leases = [{ lease_id: s.leaseId, task_id: s.taskId, session_id: s.id, expires_at: Date.now() + 30_000, task: cp.taskSpec(s.taskId) }];
  cp.dropBatches = 1e9;
  cp.renewFails = "stale_lease";
  d.transport.start();
  await waitFor(() => sessionOf(d, s.id).state === "interrupted", "the session to be interrupted");
  expect(outboxCount(d, s.id)).toBe(0);
  expect(hooked).toEqual([[s.id, "stale_lease"]]);
  expect(() => d.outbox.enqueue(s.id, "late", {})).toThrow();
});

test("#7 a stale nack interrupts a session without a result", async () => {
  const hooked: string[] = [];
  const { cp, d } = start({ hooks: { onInterrupt: (r) => void hooked.push(r.id) } });
  const s = d.seed({ state: "running", opened: true });
  cp.leases = [{ lease_id: s.leaseId, task_id: s.taskId, session_id: s.id, expires_at: Date.now() + 30_000, task: cp.taskSpec(s.taskId) }];
  cp.nackWith = "lease_expired";
  d.outbox.enqueue(s.id, "e", {});
  d.transport.start();
  await waitFor(() => sessionOf(d, s.id).state === "interrupted", "interrupted");
  expect(hooked).toEqual([s.id]);
});

test("#7 a session with a result queued ignores a stale nack: it is not interrupted, and one reconnect lets hello_ok.stored decide", async () => {
  const hooked: string[] = [];
  const { cp, d } = start({ hooks: { onInterrupt: (r) => void hooked.push(r.id) } });
  const s = d.seed({ state: "running", opened: true });
  const result = d.outbox.enqueueResult(s.id, { status: "completed" });
  cp.leases = [{ lease_id: s.leaseId, task_id: s.taskId, session_id: s.id, expires_at: Date.now() + 30_000, task: cp.taskSpec(s.taskId) }];
  cp.nackWith = "stale_lease";
  d.transport.start();
  await waitFor(() => cp.of("hello").length >= 2 && d.transport.isReady(), "the reconciling reconnect");
  expect(sessionOf(d, s.id).state).toBe("settled");
  // the result was in after all (hello_ok.stored names it): closed, never interrupted
  cp.known.add(s.id);
  cp.events.set(s.id, [{ id: result, type: "result", payload: { status: "completed" } }]);
  cp.nackWith = null;
  cp.leases = [];
  cp.dropConnections();
  await waitFor(() => sessionOf(d, s.id).state === "closed", "closed by hello_ok.stored");
  expect(hooked).toEqual([]);
  expect(outboxCount(d, s.id)).toBe(0);
});

test("#7 hello reconciliation: result stored => closed even though the lease is gone; result not stored and lease gone => interrupted", async () => {
  const hooked: string[] = [];
  const { cp, d } = start({ hooks: { onInterrupt: (r) => void hooked.push(r.id) } });
  const closedS = d.seed({ state: "running", opened: true });
  const e1 = d.outbox.enqueue(closedS.id, "e", {});
  const r1 = d.outbox.enqueueResult(closedS.id, { status: "completed" }); // the CP committed both, the ack was lost
  cp.known.add(closedS.id);
  cp.events.set(closedS.id, [
    { id: e1, type: "e", payload: {} },
    { id: r1, type: "result", payload: { status: "completed" } },
  ]);
  const lostResult = d.seed({ state: "running", opened: true });
  const e2 = d.outbox.enqueue(lostResult.id, "e", {});
  d.outbox.enqueueResult(lostResult.id, { status: "completed" });
  cp.known.add(lostResult.id);
  cp.events.set(lostResult.id, [{ id: e2, type: "e", payload: {} }]); // the lease was released without our result (swept)
  const noResult = d.seed({ state: "running", opened: true });
  d.outbox.enqueue(noResult.id, "e", {});
  const stillLive = d.seed({ state: "running", opened: true });
  cp.leases = [
    {
      lease_id: stillLive.leaseId,
      task_id: stillLive.taskId,
      session_id: stillLive.id,
      expires_at: Date.now() + 30_000,
      task: cp.taskSpec(stillLive.taskId),
    },
  ];
  d.transport.start();
  await ready(d);
  expect(sessionOf(d, closedS.id)).toMatchObject({ state: "closed" });
  expect(outboxCount(d, closedS.id)).toBe(0);
  expect(sessionOf(d, lostResult.id).state).toBe("interrupted");
  expect(sessionOf(d, noResult.id).state).toBe("interrupted");
  expect(sessionOf(d, stillLive.id).state).toBe("running");
  expect(hooked.sort()).toEqual([lostResult.id, noResult.id].sort());
});

test("#7 result committed with the ack lost, then a reconnect => closed, not interrupted", async () => {
  const hooked: string[] = [];
  const { cp, d } = start({ hooks: { onInterrupt: (r) => void hooked.push(r.id) } });
  const s = d.seed({ state: "running", opened: true });
  cp.leases = [{ lease_id: s.leaseId, task_id: s.taskId, session_id: s.id, expires_at: Date.now() + 30_000, task: cp.taskSpec(s.taskId) }];
  d.transport.start();
  await ready(d);
  // the server stores the result, releases the lease (no longer in hello_ok.leases) and loses the ack
  cp.mute = true;
  d.outbox.enqueue(s.id, "e", {});
  d.outbox.enqueueResult(s.id, { status: "completed" });
  await waitFor(() => cp.events.get(s.id)?.length === 2, "the server to store both events");
  cp.leases = [];
  cp.mute = false;
  cp.dropConnections();
  await waitFor(() => sessionOf(d, s.id).state === "closed", "closed after the reconnect");
  expect(sessionOf(d, s.id).state).toBe("closed");
  expect(outboxCount(d, s.id)).toBe(0);
  expect(hooked).toEqual([]);
});

test("a batch frame never exceeds maxBatchBytes in UTF-8 bytes, non-ASCII payloads included", async () => {
  const limit = 64 * 1024;
  const { cp, d } = start({ timing: { maxBatchBytes: limit } });
  const s = live(cp, d, { state: "running", opened: true });
  // 3-byte characters: 3x as many bytes as UTF-16 units
  for (let i = 1; i <= 120; i++) d.outbox.enqueue(s.id, "e", { i, text: "€".repeat(4000) });
  d.transport.start();
  await waitFor(() => outboxCount(d, s.id) === 0, "120 events acked");
  const sizes = cp.batches(s.id).map((f) => Buffer.byteLength(JSON.stringify(f)));
  expect(Math.max(...sizes)).toBeLessThanOrEqual(limit);
  expect(cp.batches(s.id).length).toBeGreaterThan(5);
  expect(stored(cp, s.id)).toEqual(range(120));
});
