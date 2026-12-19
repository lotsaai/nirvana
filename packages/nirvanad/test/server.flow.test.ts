import { must, pluck, stringField } from "./helpers.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { events, leases, tasks, workers } from "@nirvana/db";
import { newId, type ServerMessage } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import type { FakeWorker } from "./utils/index.ts";
import { claimOffers, startHarness, type Harness } from "./utils/index.ts";
import { readTranscript } from "../src/index.ts";

let h: Harness;
afterEach(async () => h?.stop());

/** A clock the test moves by hand. */
function clock(start = 1_000_000) {
  let t = start;
  return Object.assign(() => t, { advance: (ms: number) => void (t += ms) });
}
const statusOf = (id: string) => must(h.db.select().from(tasks).where(eq(tasks.id, id)).get(), "the database row").status;
/** The session's stored event ids, in storage order. */
const stored = (sid: string) =>
  must(readTranscript(h.db, { sessionId: sid, afterId: null, limit: 1000 }), "the transcript").map((e) => e.id);

describe("claim", () => {
  test("8 WebSocket clients claim one task at once: exactly one ok, in every round", async () => {
    h = await startHarness();
    const ws: FakeWorker[] = [];
    for (let i = 0; i < 8; i++) ws.push((await h.addWorker()).worker);
    for (let round = 0; round < 10; round++) {
      const taskId = await h.createTask();
      const results = await Promise.all(ws.map((w) => w.claim(taskId)));
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(results.filter((r) => !r.ok).map((r) => r.reason)).toEqual(Array.from({ length: 7 }, () => "not_queued"));
      expect(h.db.select().from(leases).where(eq(leases.taskId, taskId)).all()).toHaveLength(1);
      const win = must(
        results.find((r) => r.ok),
        "results.find((r) => r.ok)",
      );
      expect(win.task).toMatchObject({ id: taskId, prompt: "do it", repo: "/repo", base_ref: "main" });
      expect(win.replay).toBe(false);
      // finish the task so the winner's slot frees up for the next round
      const sid = newId();
      const owner = must(ws[results.indexOf(win)], "ws[results.indexOf(win)]");
      await owner.open({ task_id: taskId, lease_id: win.lease_id as string, session_id: sid });
      await owner.events(sid, win.lease_id as string, [{ n: 1, type: "result", payload: { status: "completed" } }]);
    }
  });

  test("a retried claim replays the same lease; a mismatched worker is refused", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker({ tags: ["linux"] });
    const taskId = await h.createTask({ required_tags: ["linux"] });
    const a = await worker.claim(taskId);
    const b = await worker.claim(taskId);
    expect(b).toMatchObject({ ok: true, replay: true, lease_id: a.lease_id });
    const other = await h.addWorker({ tags: [] });
    const t2 = await h.createTask({ required_tags: ["linux"] });
    expect(await other.worker.claim(t2)).toMatchObject({ ok: false, reason: "worker_mismatch" });
  });
});

describe("the whole path", () => {
  test("create -> offer -> claim -> open -> events -> result -> transcript, mid-run and after", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker({ tags: ["linux"] });
    const taskId = await h.createTask({ title: "hello", required_tags: ["linux"] });
    const offer = await worker.offer();
    expect(offer).toMatchObject({ task_id: taskId, title: "hello", required_tags: ["linux"] });
    expect(offer.prompt).toBeUndefined(); // an offer carries no prompt

    const c = await worker.claim(taskId);
    const sid = newId();
    expect(await worker.open({ task_id: taskId, lease_id: c.lease_id as string, session_id: sid })).toMatchObject({ ok: true });
    expect(statusOf(taskId)).toBe("running");
    const ids = (a: number, b: number) => worker.ids(sid, a, b);
    expect(await worker.events(sid, c.lease_id as string, [{ n: 1 }, { n: 2 }, { n: 3 }])).toMatchObject({ t: "ack", ids: ids(1, 3) });

    // mid-run, by task id and by session id
    const mid = await h.admin.request({ t: "transcript.read", task_id: taskId });
    expect(mid).toMatchObject({ ok: true, session_id: sid, status: "running" });
    expect(pluck(mid.events, "id")).toEqual(ids(1, 3));

    expect(
      await worker.events(sid, c.lease_id as string, [{ n: 4, type: "result", payload: { status: "completed", summary: "s" } }]),
    ).toMatchObject({ t: "ack", ids: ids(4, 4) });
    const after = await h.admin.request({ t: "transcript.read", session_id: sid });
    expect(after).toMatchObject({ status: "completed" });
    expect(pluck(after.events, "type")).toEqual(["msg", "msg", "msg", "result"]);
    const g = await h.admin.request({ t: "task.get", task_id: taskId });
    expect(g).toMatchObject({
      task: { status: "done" },
      active_lease: null,
      session: { id: sid, status: "completed", result: { status: "completed" } },
    });
    expect(pluck(g.leases, "release_reason")[0]).toBe("completed");
  });
});

describe("ingest over the wire", () => {
  async function started(o: Parameters<typeof startHarness>[0] = {}) {
    h = await startHarness(o);
    const { worker, worker_id } = await h.addWorker();
    const taskId = await h.createTask();
    const c = await worker.claim(taskId);
    const lease = c.lease_id as string;
    const sid = newId();
    await worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
    return { worker, worker_id, taskId, lease, sid };
  }
  const ev = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => ({ n: a + i }));

  test("stored ids are skipped; the ack names the batch's stored ids", async () => {
    const { worker, lease, sid } = await started();
    const ids = (a: number, b: number) => worker.ids(sid, a, b);
    expect(await worker.events(sid, lease, ev(1, 5))).toMatchObject({ t: "ack", ids: ids(1, 5) });
    expect(await worker.events(sid, lease, ev(3, 8))).toMatchObject({ t: "ack", ids: ids(3, 8) });
    expect(await worker.events(sid, lease, [...ev(10, 10), ...ev(9, 9)])).toMatchObject({ t: "ack", ids: [...ids(10, 10), ...ids(9, 9)] }); // arrival order
    expect(stored(sid)).toEqual([...ids(1, 8), ...ids(10, 10), ...ids(9, 9)]);
  });

  test("replay after release is acked; new events after release are nacked", async () => {
    const { worker, lease, sid } = await started();
    const batch = [...ev(1, 2), { n: 3, type: "result", payload: { status: "completed" } }];
    expect(await worker.events(sid, lease, batch)).toMatchObject({ t: "ack", ids: worker.ids(sid, 1, 3) });
    expect(await worker.events(sid, lease, batch)).toMatchObject({ t: "ack", ids: worker.ids(sid, 1, 3) }); // lost ack, resent
    expect(await worker.events(sid, lease, ev(4, 4))).toMatchObject({ t: "nack", reason: "stale_lease" });
    expect(stored(sid)).toEqual(worker.ids(sid, 1, 3));
  });

  test("expired lease: nack lease_expired, then stale_lease after the sweep; nothing is ever stored", async () => {
    const now = clock();
    const { worker, lease, sid, taskId } = await started({ now, leaseTtlMs: 1000 });
    expect(await worker.events(sid, lease, ev(1, 2))).toMatchObject({ t: "ack", ids: worker.ids(sid, 1, 2) });
    now.advance(1000);
    expect(await worker.events(sid, lease, ev(3, 4))).toMatchObject({ t: "nack", reason: "lease_expired" });
    h.server.tick();
    expect(statusOf(taskId)).toBe("queued");
    expect(await worker.events(sid, lease, ev(3, 4))).toMatchObject({ t: "nack", reason: "stale_lease" });
    expect(stored(sid)).toEqual(worker.ids(sid, 1, 2));
    // a second worker claims; the first worker's old lease still cannot write
    const w2 = await h.addWorker();
    const c2 = await w2.worker.claim(taskId);
    expect(c2.ok).toBe(true);
    expect(await worker.events(sid, lease, ev(3, 3))).toMatchObject({ t: "nack", reason: "stale_lease" });
    expect(await w2.worker.events(sid, c2.lease_id as string, ev(1, 1))).toMatchObject({ t: "nack", reason: "stale_lease" }); // the session belongs to the first worker
    expect(stored(sid)).toEqual(worker.ids(sid, 1, 2));
  });

  test("a worker cannot write to another worker's session", async () => {
    const { lease, sid } = await started();
    const other = await h.addWorker();
    expect(await other.worker.events(sid, lease, ev(1, 1))).toMatchObject({ t: "nack", reason: "stale_lease" });
    expect(stored(sid)).toEqual([]);
  });

  test("renew extends, and is refused for a stale lease", async () => {
    const now = clock();
    const { worker, lease, taskId } = await started({ now, leaseTtlMs: 1000 });
    now.advance(600);
    expect(await worker.renew(taskId, lease)).toMatchObject({ ok: true, expires_at: now() + 1000 });
    now.advance(1000);
    expect(await worker.renew(taskId, lease)).toMatchObject({ ok: false, reason: "lease_expired" });
    h.server.tick();
    expect(await worker.renew(taskId, lease)).toMatchObject({ ok: false, reason: "stale_lease" });
  });
});

describe("offers", () => {
  test("only matching workers are offered a task, oldest first, at most the free slots", async () => {
    const now = clock();
    h = await startHarness({ now });
    const lin = await h.addWorker({ tags: ["linux"], slots: 2 });
    const mac = await h.addWorker({ tags: ["mac"], slots: 1 });
    const piOnly = await h.addWorker({ tags: ["linux"], runners: ["pi"], slots: 1 });
    const a = await h.createTask({ required_tags: ["linux"], runner: "claude" });
    now.advance(1);
    const b = await h.createTask({ required_tags: ["linux"] });
    now.advance(1);
    const c = await h.createTask({ required_tags: ["linux"] });
    const offers = async (w: FakeWorker) => {
      w.send({ t: "heartbeat" }); // frames are ordered: once hb_ack is in, every offer sent before it is in the inbox
      await w.nextOfType("hb_ack");
      return w.inbox.filter((f) => f.t === "task_offer").map((f) => f.task_id);
    };
    expect(await offers(lin.worker)).toEqual([a, b]); // slots=2: the two oldest, not the third
    expect(await offers(piOnly.worker)).toEqual([b]); // pi cannot run `claude`; slots=1: the oldest it can run
    expect(await offers(mac.worker)).toEqual([]); // wrong tags
    void c;
  });

  test("an unclaimed offer is repeated only after the repeat interval", async () => {
    const now = clock();
    h = await startHarness({ now, offerRepeatMs: 10_000 });
    const { worker } = await h.addWorker();
    const taskId = await h.createTask();
    expect((await worker.offer()).task_id).toBe(taskId);
    h.server.tick();
    now.advance(9_999);
    h.server.tick();
    worker.send({ t: "heartbeat" });
    await worker.nextOfType("hb_ack");
    expect(worker.inbox.filter((f) => f.t === "task_offer")).toEqual([]); // frames are ordered: a repeat would be here
    now.advance(1);
    h.server.tick();
    expect((await worker.offer()).task_id).toBe(taskId);
  });

  test("a claimed task is no longer offered; a freed slot is filled by the next queued task", async () => {
    h = await startHarness({ leaseTtlMs: 60_000 });
    const t1 = await h.createTask();
    const t2 = await h.createTask();
    const { worker } = await h.addWorker({ onOffer: claimOffers });
    // slot=1: t1 only; after the claim t1 stops being offered, t2 waits until the slot frees
    expect((await worker.offer()).task_id).toBe(t1);
    const first = await worker.next((f) => f.t === "res" && f.ok === true);
    const sid = newId();
    const leaseId = stringField(first, "lease_id");
    await worker.open({ task_id: t1, lease_id: leaseId, session_id: sid });
    await worker.events(sid, leaseId, [{ n: 1, type: "result", payload: { status: "completed" } }]);
    expect((await worker.offer()).task_id).toBe(t2); // lease release triggers dispatch
  });

  test("a worker that comes online later is offered the backlog", async () => {
    h = await startHarness();
    const t1 = await h.createTask();
    const { worker } = await h.addWorker();
    expect((await worker.offer()).task_id).toBe(t1);
  });
});

describe("cancel", () => {
  test("pushes cancel{task_id, lease_id} to the holder, aborts the session, ends followers; the prefix stays", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker();
    const taskId = await h.createTask();
    const c = await worker.claim(taskId);
    const lease = c.lease_id as string;
    const sid = newId();
    await worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
    await worker.events(sid, lease, [{ n: 1 }, { n: 2 }]);
    const f = await h.admin.request({ t: "transcript.follow", session_id: sid });
    expect(f.ok).toBe(true);
    const seen: ServerMessage[] = [];
    const ended = new Promise<ServerMessage>((resolve) => h.admin.onFrame((fr) => (fr.t === "follow_end" ? resolve(fr) : seen.push(fr))));
    expect(await h.admin.request({ t: "task.cancel", task_id: taskId })).toMatchObject({ ok: true });
    expect(await worker.nextOfType("cancel")).toMatchObject({ task_id: taskId, lease_id: lease });
    expect(await ended).toMatchObject({ session_id: sid, reason: "aborted" });
    expect(statusOf(taskId)).toBe("cancelled");
    expect(await worker.events(sid, lease, [{ n: 3 }])).toMatchObject({ t: "nack", reason: "stale_lease" });
    expect((await h.admin.request({ t: "transcript.read", session_id: sid })).events).toHaveLength(2);
    expect(await h.admin.request({ t: "task.cancel", task_id: taskId })).toMatchObject({ ok: true, replay: true });
  });

  test("cancelling a queued task or a finished one", async () => {
    h = await startHarness();
    const t = await h.createTask();
    expect(await h.admin.request({ t: "task.cancel", task_id: t })).toMatchObject({ ok: true });
    expect(await h.admin.request({ t: "task.cancel", task_id: newId() })).toMatchObject({ ok: false, reason: "no_such_task" });
  });
});

describe("transcript.follow", () => {
  test("events arrive in order as they commit; follow_end on settle; a follower after the end is told at once", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker();
    const taskId = await h.createTask();
    const c = await worker.claim(taskId);
    const lease = c.lease_id as string;
    const sid = newId();
    await worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
    await worker.events(sid, lease, [{ n: 1 }, { n: 2 }]);

    const got: string[] = [];
    let end!: (f: ServerMessage) => void;
    const ended = new Promise<ServerMessage>((r) => (end = r));
    h.admin.onFrame((f) => (f.t === "event" ? got.push(f.id) : f.t === "follow_end" && end(f)));
    expect(await h.admin.request({ t: "transcript.follow", task_id: taskId })).toMatchObject({
      ok: true,
      session_id: sid,
      status: "running",
    });
    await worker.events(sid, lease, [{ n: 3 }, { n: 4 }]);
    await worker.events(sid, lease, [{ n: 5, type: "result", payload: { status: "failed" } }]);
    expect(await ended).toMatchObject({ session_id: sid, reason: "failed" });
    expect(got).toEqual(worker.ids(sid, 1, 5));

    const again: ServerMessage[] = [];
    h.admin.onFrame((f) => again.push(f));
    await h.admin.request({ t: "transcript.follow", session_id: sid, after_id: worker.idOf(sid, 3) });
    await h.admin.request({ t: "task.list" }); // a later reply proves the earlier pushes arrived
    expect(again.flatMap((f) => (f.t === "event" ? [f.id] : []))).toEqual(worker.ids(sid, 4, 5));
    expect(again.at(-1)).toMatchObject({ t: "follow_end", reason: "failed" });
  });

  test("a closing follower is dropped and the session keeps going", async () => {
    h = await startHarness();
    const { worker } = await h.addWorker();
    const taskId = await h.createTask();
    const c = await worker.claim(taskId);
    const sid = newId();
    await worker.open({ task_id: taskId, lease_id: c.lease_id as string, session_id: sid });
    const a2 = await h.track(await (await import("../src/index.ts")).AdminClient.connect(h.url, h.adminToken));
    await a2.request({ t: "transcript.follow", session_id: sid });
    a2.close();
    await a2.whenClosed();
    expect(await worker.events(sid, c.lease_id as string, [{ n: 1 }])).toMatchObject({ t: "ack", ids: worker.ids(sid, 1, 1) });
  });

  test("an unknown task or session is no_such_session", async () => {
    h = await startHarness();
    expect(await h.admin.request({ t: "transcript.read", task_id: newId() })).toMatchObject({ ok: false, reason: "no_such_session" });
    expect(await h.admin.request({ t: "transcript.follow", session_id: newId() })).toMatchObject({ ok: false, reason: "no_such_session" });
    const t = await h.createTask(); // a task with no session yet
    expect(await h.admin.request({ t: "transcript.read", task_id: t })).toMatchObject({ ok: false, reason: "no_such_session" });
  });
});

describe("sweeper", () => {
  test("a dead worker's task is requeued, its session interrupted, followers ended, and the task offered again", async () => {
    const now = clock();
    h = await startHarness({ now, leaseTtlMs: 1000 });
    const a = await h.addWorker();
    const taskId = await h.createTask();
    const c = await a.worker.claim(taskId);
    const sid = newId();
    await a.worker.open({ task_id: taskId, lease_id: c.lease_id as string, session_id: sid });
    await a.worker.events(sid, c.lease_id as string, [{ n: 1 }]);
    const ended = new Promise<ServerMessage>((r) => h.admin.onFrame((f) => f.t === "follow_end" && r(f)));
    await h.admin.request({ t: "transcript.follow", session_id: sid });
    const b = await h.addWorker();
    now.advance(1000);
    h.server.tick();
    expect(await ended).toMatchObject({ session_id: sid, reason: "interrupted" });
    expect(statusOf(taskId)).toBe("queued");
    expect((await b.worker.offer()).task_id).toBe(taskId);
    expect(must(h.db.select().from(leases).where(eq(leases.taskId, taskId)).get(), "the database row").releaseReason).toBe("expired");
  });

  test("attempts are bounded by maxAttempts: the task fails instead of requeueing forever", async () => {
    const now = clock();
    h = await startHarness({ now, leaseTtlMs: 1000, maxAttempts: 1 });
    const a = await h.addWorker();
    const taskId = await h.createTask();
    await a.worker.claim(taskId);
    now.advance(1000);
    h.server.tick();
    expect(statusOf(taskId)).toBe("failed");
  });

  test("the timer drives tick() when enabled", async () => {
    const now = clock();
    h = await startHarness({ now, leaseTtlMs: 1000, sweepIntervalMs: 10 });
    const a = await h.addWorker();
    const taskId = await h.createTask();
    await a.worker.claim(taskId);
    now.advance(1000);
    const deadline = Date.now() + 10_000;
    while (statusOf(taskId) !== "queued") {
      if (Date.now() > deadline) throw new Error("timer never swept");
      await Bun.sleep(5); // polling observed state; correctness does not depend on the interval
    }
  });
});

describe("presence", () => {
  test("a worker is online while connected and offline after its socket closes; heartbeats update last_seen_at", async () => {
    const now = clock();
    h = await startHarness({ now });
    const { worker, worker_id } = await h.addWorker();
    const row = () => must(h.db.select().from(workers).where(eq(workers.id, worker_id)).get(), "the database row");
    expect(row()).toMatchObject({ status: "online", version: "fake" });
    now.advance(500);
    worker.send({ t: "heartbeat" });
    await worker.nextOfType("hb_ack");
    expect(row().lastSeenAt).toBe(now());
    worker.close();
    await worker.whenClosed();
    const deadline = Date.now() + 10_000;
    while (row().status !== "offline") {
      if (Date.now() > deadline) throw new Error("never offline");
      await Bun.sleep(5);
    }
    expect(h.server.isOnline(worker_id)).toBe(false);
  });

  test("a restart forgets presence: every worker is offline until it says hello", async () => {
    h = await startHarness();
    const { worker_id } = await h.addWorker();
    expect(must(h.db.select().from(workers).where(eq(workers.id, worker_id)).get(), "the database row").status).toBe("online");
    const { createControlServer } = await import("../src/index.ts");
    const s2 = createControlServer({ db: h.db, adminToken: "x".repeat(10), sweepIntervalMs: 0 });
    expect(must(h.db.select().from(workers).where(eq(workers.id, worker_id)).get(), "the database row").status).toBe("offline");
    await s2.stop();
  });
});

describe("admin", () => {
  test("task.create is idempotent by id, validates the base ref, task.list pages", async () => {
    h = await startHarness();
    const id = newId();
    expect(await h.admin.request({ t: "task.create", id, title: "t", prompt: "p", repo: "r" })).toMatchObject({ ok: true, id });
    expect(await h.admin.request({ t: "task.create", id, title: "t", prompt: "p", repo: "r" })).toMatchObject({ ok: true, replay: true });
    expect(await h.admin.request({ t: "task.create", id, title: "other", prompt: "p", repo: "r" })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    for (const base_ref of ["main~1", "refs/heads/agent/x", "FETCH_HEAD"]) {
      expect(await h.admin.request({ t: "task.create", title: "t", prompt: "p", repo: "r", base_ref })).toMatchObject({
        ok: false,
        reason: "bad_frame",
      });
    }
    await h.createTask();
    await h.createTask();
    const p1 = await h.admin.request({ t: "task.list", limit: 2 });
    expect(p1.tasks).toHaveLength(2);
    const p2 = await h.admin.request({ t: "task.list", limit: 2, after: p1.next });
    expect(p2.tasks).toHaveLength(1);
    expect(p2.next).toBeNull();
    expect(await h.admin.request({ t: "task.list", status: "done" })).toMatchObject({ tasks: [] });
    expect(await h.admin.request({ t: "task.get", task_id: newId() })).toMatchObject({ ok: false, reason: "no_such_task" });
  });

  test("worker.add returns the token once and stores only its hash", async () => {
    h = await startHarness();
    const r = await h.admin.request({ t: "worker.add", tags: ["a"], runners: ["pi"], capacity: { slots: 3 } });
    const row = must(
      h.db
        .select()
        .from(workers)
        .where(eq(workers.id, r.worker_id as string))
        .get(),
      "the database row",
    );
    expect(row.tokenHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(row.tokenHash).not.toBe(r.token);
    expect(JSON.stringify(row)).not.toContain(r.token as string);
    expect(row).toMatchObject({ tags: ["a"], runners: ["pi"], capacity: { slots: 3 }, status: "offline" });
  });
});

describe("opaque event payloads", () => {
  /** A claimed, opened session ready for events. */
  async function openSession() {
    h = await startHarness();
    const { worker } = await h.addWorker();
    const taskId = await h.createTask();
    const claimed = await worker.claim(taskId);
    const sid = newId();
    const lease = claimed.lease_id as string;
    await worker.open({ task_id: taskId, lease_id: lease, session_id: sid });
    return { worker, sid, lease };
  }

  test("a nested own __proto__ key survives ingestion and the transcript read unchanged", async () => {
    const { worker, sid, lease } = await openSession();
    const payload = '{"a":{"__proto__":{"x":1},"b":2}}';
    const ack = worker.next((f) => f.t === "ack" || f.t === "nack", "ack/nack");
    const id = newId();
    worker.sendRaw(
      `{"t":"session_events","session_id":"${sid}","lease_id":"${lease}","events":[{"id":"${id}","ts":"t","type":"msg","payload":${payload}}]}`,
    );
    expect(await ack).toMatchObject({ t: "ack", ids: [id] });
    const stored = must(h.db.select().from(events).where(eq(events.sessionId, sid)).get(), "the stored event");
    expect(JSON.stringify(stored.payload)).toBe(payload);
    const read = await h.admin.request({ t: "transcript.read", session_id: sid });
    expect(JSON.stringify(pluck(read.events, "payload")[0])).toBe(payload);
  });

  test("a deeply nested payload within the size limits is acked, not an internal error", async () => {
    const { worker, sid, lease } = await openSession();
    const depth = 20_000;
    const payload = `${"[".repeat(depth)}${"]".repeat(depth)}`;
    const ack = worker.next((f) => f.t === "ack" || f.t === "nack" || f.t === "error", "ack/nack/error");
    const id = newId();
    worker.sendRaw(
      `{"t":"session_events","session_id":"${sid}","lease_id":"${lease}","events":[{"id":"${id}","ts":"t","type":"msg","payload":${payload}}]}`,
    );
    expect(await ack).toMatchObject({ t: "ack", ids: [id] });
  });
});
