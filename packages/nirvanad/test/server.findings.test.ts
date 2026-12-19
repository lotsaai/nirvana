import { must, pluck, stringField } from "./helpers.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { sessions, tasks, workers } from "@nirvana/db";
import { newId, type ServerMessage } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import { AdminClient, readTranscript } from "../src/index.ts";
import { FakeWorker, declineOffers, startHarness, type Harness } from "./utils/index.ts";

// One test group per review finding (m2m3-plan-triage.md) that PR2 owns, over the real WebSocket.

let h: Harness;
afterEach(async () => h?.stop());

function clock(start = 1_000_000) {
  let t = start;
  return Object.assign(() => t, { advance: (ms: number) => void (t += ms) });
}
/** The session's stored event ids, in storage order. */
const stored = (sid: string) =>
  must(readTranscript(h.db, { sessionId: sid, afterId: null, limit: 1000 }), "the transcript").map((e) => e.id);
const ev = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => ({ n: a + i }));
const waitFor = async (what: string, ok: () => boolean) => {
  const end = Date.now() + 10_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(2);
  }
};

async function running(o: Parameters<typeof startHarness>[0] = {}) {
  h = await startHarness(o);
  const w = await h.addWorker();
  const taskId = await h.createTask();
  const c = await w.worker.claim(taskId);
  const lease = c.lease_id as string;
  const sid = newId();
  await w.worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
  return { ...w, taskId, lease, sid };
}

describe("#5 one terminal item per session", () => {
  test("completed, then failed, then more events: settles on completed, 3 stored and acked", async () => {
    const { worker, taskId, lease, sid } = await running();
    const ack = await worker.events(sid, lease, [
      ...ev(1, 2),
      { n: 3, type: "result", payload: { status: "completed" } },
      { n: 4, type: "result", payload: { status: "failed" } },
      ...ev(5, 6),
    ]);
    expect(ack).toMatchObject({ t: "ack", ids: worker.ids(sid, 1, 3) });
    expect(stored(sid)).toEqual(worker.ids(sid, 1, 3));
    expect(must(h.db.select().from(tasks).where(eq(tasks.id, taskId)).get(), "the database row").status).toBe("done");
    expect(must(h.db.select().from(sessions).where(eq(sessions.id, sid)).get(), "the database row").status).toBe("completed");
  });

  test("an invalid terminal payload is nacked bad_terminal and nothing from the batch is committed", async () => {
    const { worker, lease, sid, taskId } = await running();
    const nack = await worker.events(sid, lease, [...ev(1, 2), { n: 3, type: "result", payload: { status: "banana" } }]);
    expect(nack).toMatchObject({ t: "nack", reason: "bad_terminal" });
    expect(stored(sid)).toEqual([]);
    expect(must(h.db.select().from(tasks).where(eq(tasks.id, taskId)).get(), "the database row").status).toBe("running");
  });
});

describe("#8 session liveness", () => {
  test("session_open replay: wrong task id is a conflict; after a sweep it is stale_lease", async () => {
    const now = clock();
    const { worker, taskId, lease, sid } = await running({ now, leaseTtlMs: 1000 });
    const other = await h.createTask();
    expect(await worker.open({ task_id: other, lease_id: lease, session_id: sid })).toMatchObject({ ok: false, reason: "conflict" });
    expect(await worker.open({ task_id: taskId, lease_id: lease, session_id: sid })).toMatchObject({ ok: true, replay: true });
    now.advance(1000);
    h.server.tick();
    expect(await worker.open({ task_id: taskId, lease_id: lease, session_id: sid })).toMatchObject({ ok: false, reason: "stale_lease" });
  });

  test("sweep ends a follower with follow_end{interrupted}; the committed prefix stays readable", async () => {
    const now = clock();
    const { worker, lease, sid } = await running({ now, leaseTtlMs: 1000 });
    await worker.events(sid, lease, ev(1, 3));
    const ended = new Promise<ServerMessage>((r) => h.admin.onFrame((f) => f.t === "follow_end" && r(f)));
    await h.admin.request({ t: "transcript.follow", session_id: sid, after_id: worker.idOf(sid, 3) });
    now.advance(1000);
    h.server.tick();
    expect(await ended).toMatchObject({ reason: "interrupted" });
    const r = await h.admin.request({ t: "transcript.read", session_id: sid });
    expect(r).toMatchObject({ status: "interrupted" });
    expect(pluck(r.events, "id")).toEqual(worker.ids(sid, 1, 3));
  });
});

describe("#10 worker scoping and presence", () => {
  test("hello with another worker's session ids returns no stored ids for them", async () => {
    const { sid, lease, worker, token } = await running();
    await worker.events(sid, lease, ev(1, 4));
    const intruder = await h.addWorker({
      sessions: [
        { session_id: sid, unacked: worker.ids(sid, 1, 4) },
        { session_id: newId(), unacked: [] },
      ],
    });
    expect(intruder.worker.helloOk.stored).toEqual({});
    // the owner (a new socket for the same worker id) does get the stored ids among those it lists
    const again = h.track(
      await FakeWorker.connect(h.url, { token, sessions: [{ session_id: sid, unacked: [...worker.ids(sid, 2, 3), worker.idOf(sid, 9)] }] }),
    );
    expect(again.helloOk.stored).toEqual({ [sid]: worker.ids(sid, 2, 3) });
  });

  test("a second hello supersedes the first (4409); closing the old socket leaves the worker online and claims still succeed", async () => {
    h = await startHarness();
    const { worker: first, worker_id, token } = await h.addWorker();
    const second = h.track(await FakeWorker.connect(h.url, { token }));
    await first.whenClosed();
    expect(must(first.closed, "first.closed").code).toBe(4409);
    // Wait until the server has processed the old socket's close (admin + second remain), then look at presence.
    await waitFor("server processed the old close", () => h.server.connections() === 2);
    const row = () => must(h.db.select().from(workers).where(eq(workers.id, worker_id)).get(), "the database row");
    expect(row().status).toBe("online");
    expect(h.server.isOnline(worker_id)).toBe(true);
    expect(await second.claim(await h.createTask())).toMatchObject({ ok: true });
  });
});

describe("#1 hello_ok.leases", () => {
  test("lists a committed claim whose res was never delivered, and not an expired one", async () => {
    const now = clock();
    h = await startHarness({ now, leaseTtlMs: 1000 });
    const { worker, token, worker_id } = await h.addWorker();
    const taskId = await h.createTask({ prompt: "the spec" });
    // claim, and drop the socket without reading the reply
    worker.send({ t: "claim", rid: newId(), task_id: taskId });
    worker.close();
    await worker.whenClosed();
    await waitFor(
      "claim committed",
      () => must(h.db.select().from(tasks).where(eq(tasks.id, taskId)).get(), "the database row").status === "leased",
    );
    const back = h.track(await FakeWorker.connect(h.url, { token }));
    expect(back.helloOk.leases).toHaveLength(1);
    const leases = back.helloOk.leases;
    const lease = must(Array.isArray(leases) ? leases[0] : undefined, "the hello lease");
    expect(lease).toMatchObject({
      task_id: taskId,
      session_id: null,
      task: { id: taskId, prompt: "the spec" },
      expires_at: now() + 1000,
    });
    // the claim replays to the same lease
    expect(await back.claim(taskId)).toMatchObject({ ok: true, replay: true, lease_id: stringField(lease, "lease_id") });
    // and an expired lease is not listed
    back.close();
    await back.whenClosed();
    now.advance(1000);
    const later = h.track(await FakeWorker.connect(h.url, { token }));
    expect(later.helloOk.leases).toEqual([]);
    void worker_id;
  });

  test("lists the session id once the session is open", async () => {
    const { token, sid, lease } = await running();
    const back = h.track(await FakeWorker.connect(h.url, { token }));
    expect(back.helloOk.leases).toMatchObject([{ lease_id: lease, session_id: sid }]);
  });
});

describe("#11 declines", () => {
  test("a declined (task, worker) pair is not offered again while another queued task is; task.get shows the reason", async () => {
    const now = clock();
    h = await startHarness({ now, offerRepeatMs: 1000 });
    const t1 = await h.createTask({ title: "retained" });
    now.advance(1);
    const t2 = await h.createTask({ title: "fresh" });
    const { worker, worker_id } = await h.addWorker({ onOffer: declineOffers("workspace retained") });
    // slots=1: the oldest (t1) is offered first and declined, then t2 takes its place
    expect(await worker.next((f) => f.t === "task_offer" && f.task_id === t1)).toBeTruthy();
    expect(await worker.next((f) => f.t === "task_offer" && f.task_id === t2)).toBeTruthy();
    expect(h.server.declinesFor(t1).get(worker_id)).toBe("workspace retained");
    // many ticks and re-offer intervals later t1 is still never offered to this worker
    for (let i = 0; i < 3; i++) {
      now.advance(1000);
      h.server.tick();
    }
    worker.send({ t: "heartbeat" });
    await worker.nextOfType("hb_ack");
    expect(worker.inbox.filter((f) => f.t === "task_offer" && f.task_id === t1)).toEqual([]);
    const g = await h.admin.request({ t: "task.get", task_id: t1 });
    expect(g.declines).toEqual([{ worker_id, reason: "workspace retained" }]);
    expect(stringField(g.task, "status")).toBe("queued");
    // another worker is offered it; the decline is per pair
    const other = await h.addWorker({});
    expect((await other.worker.next((f) => f.t === "task_offer" && f.task_id === t1)).task_id).toBe(t1);
    // an admin can cancel it
    expect(await h.admin.request({ t: "task.cancel", task_id: t1 })).toMatchObject({ ok: true });
  });

  test("a decline holds no slot: the declining worker is offered the next task", async () => {
    h = await startHarness();
    const t1 = await h.createTask();
    const { worker } = await h.addWorker({ onOffer: declineOffers() });
    await worker.next((f) => f.t === "task_offer" && f.task_id === t1);
    const t2 = await h.createTask();
    expect((await worker.next((f) => f.t === "task_offer" && f.task_id === t2)).task_id).toBe(t2);
  });

  test("declines are in memory only: a restarted server forgets them", async () => {
    h = await startHarness();
    const t1 = await h.createTask();
    const { worker, worker_id } = await h.addWorker({ onOffer: declineOffers() });
    await worker.next((f) => f.t === "task_offer");
    await waitFor("decline recorded", () => h.server.declinesFor(t1).has(worker_id));
    const { createControlServer } = await import("../src/index.ts");
    const s2 = createControlServer({ db: h.db, adminToken: "y".repeat(12), sweepIntervalMs: 0 });
    expect(s2.declinesFor(t1).size).toBe(0);
    await s2.stop();
  });
});

describe("#14 transcript by task", () => {
  test("after a requeue, read{task_id} returns the newer session's id and events; follow{session_id, after_id} resumes without gaps or repeats", async () => {
    const now = clock();
    h = await startHarness({ now, leaseTtlMs: 1000 });
    const a = await h.addWorker();
    const taskId = await h.createTask();
    const c1 = await a.worker.claim(taskId);
    const s1 = newId();
    await a.worker.open({ task_id: taskId, lease_id: c1.lease_id as string, session_id: s1 });
    await a.worker.events(s1, c1.lease_id as string, ev(1, 5));
    now.advance(1000);
    h.server.tick(); // sweep: the task is requeued
    const b = await h.addWorker();
    const c2 = await b.worker.claim(taskId);
    const s2 = newId();
    await b.worker.open({ task_id: taskId, lease_id: c2.lease_id as string, session_id: s2 });
    await b.worker.events(s2, c2.lease_id as string, ev(1, 2));

    const byTask = await h.admin.request({ t: "transcript.read", task_id: taskId });
    expect(byTask.session_id).toBe(s2);
    expect(pluck(byTask.events, "id")).toEqual(b.worker.ids(s2, 1, 2));
    const old = await h.admin.request({ t: "transcript.read", session_id: s1, after_id: a.worker.idOf(s1, 3) });
    expect(pluck(old.events, "id")).toEqual(a.worker.ids(s1, 4, 5));
    // an id that is not an event of the session is refused
    expect(await h.admin.request({ t: "transcript.read", session_id: s2, after_id: a.worker.idOf(s1, 3) })).toMatchObject({
      ok: false,
      reason: "no_such_event",
    });

    // a follower of the new session that saw event 1 resumes after it; it sees 2, then the live 3..5, once each
    const got: string[] = [];
    let end!: () => void;
    const ended = new Promise<void>((r) => (end = r));
    h.admin.onFrame((f) => (f.t === "event" && f.session_id === s2 ? got.push(f.id) : f.t === "follow_end" && end()));
    expect(await h.admin.request({ t: "transcript.follow", session_id: s2, after_id: b.worker.idOf(s2, 1) })).toMatchObject({
      ok: true,
      session_id: s2,
    });
    await b.worker.events(s2, c2.lease_id as string, [...ev(3, 4), { n: 5, type: "result", payload: { status: "completed" } }]);
    await ended;
    expect(got).toEqual(b.worker.ids(s2, 2, 5));
  });
});

describe("admin connection is not a worker", () => {
  test("an admin connection is not counted online", async () => {
    h = await startHarness();
    const c = await AdminClient.connect(h.url, h.adminToken);
    h.track(c);
    expect(h.db.select().from(workers).all()).toEqual([]);
  });
});
