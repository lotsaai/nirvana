import { describe, expect, test } from "bun:test";
import { events, leases, sessions, tasks } from "@nirvana/db";
import { newId, type Json } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import {
  cancel,
  claim,
  createTask,
  cursorsFor,
  ingestEvents,
  liveLeasesFor,
  openSession,
  readTranscript,
  sessionForTask,
  sweep,
} from "../src/index.ts";
import { addTask, addWorker, at, memDb, must } from "./helpers.ts";

import type { InEvent } from "../src/index.ts";
const ev = (from: number, to: number): InEvent[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ seq: from + i, ts: "t", type: "msg", payload: { i: from + i } }));
const term = (seq: number, status: string, extra: object = {}): InEvent => ({
  seq,
  ts: "t",
  type: "result",
  payload: { status, summary: "s", ...extra },
});

function setup() {
  const { db } = memDb();
  const w = addWorker(db);
  const w2 = addWorker(db);
  const T = addTask(db);
  const L = (claim(db, { taskId: T, workerId: w, ttlMs: 1000, now: at(0) }) as { leaseId: string }).leaseId;
  const S = newId();
  expect(openSession(db, { sessionId: S, taskId: T, workerId: w, leaseId: L, runner: "claude", now: at(1) })).toEqual({ ok: true });
  const ingest = (events: InEvent[], now: number, o: { lease?: string; worker?: string; session?: string } = {}) =>
    ingestEvents(db, { sessionId: o.session ?? S, workerId: o.worker ?? w, leaseId: o.lease ?? L, events, now: at(now) });
  return { db, w, w2, T, S, L, ingest };
}
const seqs = (db: ReturnType<typeof memDb>["db"]) =>
  db
    .select()
    .from(events)
    .all()
    .map((e) => e.seq)
    .sort((a, b) => a - b);

describe("createTask base ref", () => {
  test("rejects shapes the validator rejects; stores nothing", () => {
    const { db } = memDb();
    for (const baseRef of ["main~1", "refs/heads/agent", "refs/pull/1/head", "FETCH_HEAD", "a..b", "-x"]) {
      expect(createTask(db, { title: "t", prompt: "p", repo: "r", baseRef, now: at(0) })).toMatchObject({
        ok: false,
        reason: "bad_request",
      });
    }
    expect(db.select().from(tasks).all()).toEqual([]);
    expect(createTask(db, { title: "t", prompt: "p", repo: "r", baseRef: "refs/tags/v1", now: at(0) })).toMatchObject({ ok: true });
  });
});

describe("openSession", () => {
  test("idempotent, moves the task to running, rejects non-v7 ids", () => {
    const { db, w, T, S, L } = setup();
    expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("running");
    expect(openSession(db, { sessionId: S, taskId: T, workerId: w, leaseId: L, runner: "claude", now: at(9) })).toMatchObject({
      ok: true,
      replay: true,
    });
    expect(() => openSession(db, { sessionId: crypto.randomUUID(), taskId: T, workerId: w, leaseId: L, runner: "claude" })).toThrow(
      /UUID v7/u,
    );
  });
  test("a second session id for the same lease is a conflict", () => {
    const { db, w, T, L } = setup();
    expect(openSession(db, { sessionId: newId(), taskId: T, workerId: w, leaseId: L, runner: "claude", now: at(2) })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
  });
  test("#8 a replay is validated: wrong task id is a conflict; after a sweep it is stale_lease", () => {
    const { db, w, T, S, L } = setup();
    const T2 = addTask(db);
    expect(openSession(db, { sessionId: S, taskId: T2, workerId: w, leaseId: L, runner: "claude", now: at(2) })).toMatchObject({
      ok: false,
      reason: "conflict",
    });
    expect(sweep(db, { now: at(5000) })).toMatchObject({ requeued: [T] });
    expect(openSession(db, { sessionId: S, taskId: T, workerId: w, leaseId: L, runner: "claude", now: at(5001) })).toMatchObject({
      ok: false,
      reason: "stale_lease",
    });
  });
  test("a stale or foreign worker cannot open", () => {
    const { db, w2, T } = setup();
    expect(openSession(db, { sessionId: newId(), taskId: T, workerId: w2, leaseId: newId(), runner: "pi", now: at(2) })).toMatchObject({
      ok: false,
      reason: "stale_lease",
    });
  });
});

describe("ingestEvents", () => {
  test("contiguous, idempotent, gap-safe; the ack is cumulative", () => {
    const { db, S, ingest } = setup();
    expect(ingest(ev(1, 5), 2)).toMatchObject({ ok: true, ack: 5, inserted: 5 });
    expect(ingest(ev(3, 8), 3)).toMatchObject({ ok: true, ack: 8, inserted: 3 }); // overlap: duplicates dropped
    expect(ingest(ev(11, 12), 4)).toMatchObject({ ok: true, ack: 8, inserted: 0 }); // gap: nothing stored
    expect(ingest([...ev(9, 9), ...ev(11, 11)], 5)).toMatchObject({ ok: true, ack: 9, inserted: 1 }); // prefix up to the gap
    expect(seqs(db)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").lastEventSeq).toBe(9);
  });
  test("out-of-order items inside a batch are sorted", () => {
    const { db, ingest } = setup();
    expect(ingest([...ev(2, 3), ...ev(1, 1)], 2)).toMatchObject({ ack: 3, inserted: 3 });
    expect(seqs(db)).toEqual([1, 2, 3]);
  });
  test("a result settles session, task and lease together; a replay afterwards is still acked, new events are not", () => {
    const { db, T, S, L, ingest } = setup();
    const batch = [...ev(1, 3), term(4, "completed", { n: 1 })];
    expect(ingest(batch, 5)).toMatchObject({ ok: true, ack: 4, settled: "completed" });
    expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("done");
    expect(must(db.select().from(leases).where(eq(leases.id, L)).get(), "the database row").releaseReason).toBe("completed");
    const s = must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row");
    expect(s.status).toBe("completed");
    expect(s.result).toMatchObject({ status: "completed", n: 1 });
    expect(ingest(batch, 99999)).toMatchObject({ ok: true, ack: 4, inserted: 0 }); // lost ack, resent after release
    expect(ingest(ev(5, 5), 6)).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(seqs(db)).toEqual([1, 2, 3, 4]);
  });
  test("failed and aborted results fail the task", () => {
    for (const status of ["failed", "aborted"] as const) {
      const { db, T, S, ingest } = setup();
      expect(ingest([term(1, status)], 2)).toMatchObject({ ok: true, settled: status });
      expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("failed");
      expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe(status);
    }
  });
  test("#5 completed, then failed, then more events: settles on completed and stores 3 of the items", () => {
    const { db, T, S, ingest } = setup();
    const r = ingest([...ev(1, 2), term(3, "completed"), term(4, "failed"), ...ev(5, 6)], 2);
    expect(r).toMatchObject({ ok: true, ack: 3, inserted: 3 });
    expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("done");
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe("completed");
    expect(seqs(db)).toEqual([1, 2, 3]);
  });
  test("#5 an invalid terminal payload is bad_terminal and nothing from the batch is committed", () => {
    const payloads: Json[] = [{ status: "banana" }, {}, null, "completed", { status: "waiting" }];
    for (const payload of payloads) {
      const { db, T, S, ingest } = setup();
      const r = ingest([...ev(1, 2), { seq: 3, ts: "t", type: "result", payload }], 2);
      expect(r).toMatchObject({ ok: false, reason: "bad_terminal" });
      expect(db.select().from(events).all()).toEqual([]);
      expect(db.select().from(sessions).where(eq(sessions.id, S)).get()).toMatchObject({ status: "running", lastEventSeq: 0 });
      expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("running");
      // the worker fixes its result and resends
      expect(ingest([...ev(1, 2), term(3, "completed")], 3)).toMatchObject({ ok: true, ack: 3 });
    }
  });
  test("a terminal item behind a gap is not looked at (it is not taken)", () => {
    const { db, ingest } = setup();
    expect(ingest([term(5, "banana")], 2)).toMatchObject({ ok: true, ack: 0, inserted: 0 });
    expect(db.select().from(events).all()).toEqual([]);
  });
  test("stale and expired holders cannot write; nothing is stored", () => {
    const { db, T, w, S, L, ingest } = setup();
    expect(ingest(ev(1, 2), 1000)).toMatchObject({ ok: false, reason: "lease_expired" });
    sweep(db, { now: at(1000) });
    expect(ingest(ev(1, 2), 1001)).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(db.select().from(events).all()).toEqual([]);
    const L2 = (claim(db, { taskId: T, workerId: w, ttlMs: 1000, now: at(1002) }) as { leaseId: string }).leaseId;
    expect(ingest(ev(1, 2), 1003, { lease: L2 })).toMatchObject({ ok: false, reason: "stale_lease" }); // the session is bound to the old lease
    expect(ingest(ev(1, 2), 1003, { session: newId() })).toMatchObject({ ok: false, reason: "no_such_session" });
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe("interrupted");
    void L;
  });
  test("another worker cannot write to the session", () => {
    const { db, w2, ingest } = setup();
    expect(ingest(ev(1, 1), 2, { worker: w2 })).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(db.select().from(events).all()).toEqual([]);
  });
  test("a cancelled task's session rejects further events, the prefix stays", () => {
    const { db, T, S, ingest } = setup();
    ingest(ev(1, 3), 2);
    expect(cancel(db, { taskId: T, now: at(3) })).toEqual({ ok: true });
    expect(ingest(ev(4, 4), 4)).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(seqs(db)).toEqual([1, 2, 3]);
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe("aborted");
  });
});

describe("reads", () => {
  test("#10 cursors are scoped to the worker's own sessions", () => {
    const { db, w, w2, S, ingest } = setup();
    ingest(ev(1, 4), 2);
    expect(cursorsFor(db, { workerId: w, sessionIds: [S, newId()] })).toEqual({ [S]: 4 });
    expect(cursorsFor(db, { workerId: w2, sessionIds: [S] })).toEqual({});
    expect(cursorsFor(db, { workerId: w, sessionIds: [] })).toEqual({});
  });
  test("#1 live leases list a committed claim whose reply was never delivered, and not an expired one", () => {
    const { db, w, w2, T, L, S } = setup();
    const T2 = addTask(db);
    const L2 = (claim(db, { taskId: T2, workerId: w, ttlMs: 5000, now: at(10) }) as { leaseId: string }).leaseId; // claimed, never opened
    const live = liveLeasesFor(db, { workerId: w, now: at(100) });
    expect(live.map((l) => [l.leaseId, l.task.id, l.sessionId])).toEqual([
      [L, T, S],
      [L2, T2, null],
    ]);
    expect(must(live[1], "live[1]").task).toMatchObject({ id: T2, prompt: "p" });
    expect(liveLeasesFor(db, { workerId: w2, now: at(100) })).toEqual([]);
    expect(liveLeasesFor(db, { workerId: w, now: at(1000) }).map((l) => l.leaseId)).toEqual([L2]); // L expired at 1000
    expect(liveLeasesFor(db, { workerId: w, now: at(5010) })).toEqual([]);
  });
  test("a released lease is not live", () => {
    const { db, w, ingest } = setup();
    ingest([term(1, "completed")], 2);
    expect(liveLeasesFor(db, { workerId: w, now: at(3) })).toEqual([]);
  });
  test("#14 a task resolves to its latest session; seq restarts per session; a follower resumes by (session, after_seq)", () => {
    const { db, w, T, S, ingest } = setup();
    ingest(ev(1, 5), 2);
    sweep(db, { now: at(5000) });
    const L2 = (claim(db, { taskId: T, workerId: w, ttlMs: 1000, now: at(5001) }) as { leaseId: string }).leaseId;
    const S2 = newId();
    openSession(db, { sessionId: S2, taskId: T, workerId: w, leaseId: L2, runner: "claude", now: at(5002) });
    ingest(ev(1, 2), 5003, { lease: L2, session: S2 });
    expect(must(sessionForTask(db, T), "sessionForTask(db, T)").id).toBe(S2);
    expect(readTranscript(db, { sessionId: S2, afterSeq: 0, limit: 100 }).map((e) => e.seq)).toEqual([1, 2]);
    expect(readTranscript(db, { sessionId: S, afterSeq: 3, limit: 100 }).map((e) => e.seq)).toEqual([4, 5]);
    expect(readTranscript(db, { sessionId: S, afterSeq: 0, limit: 2 }).map((e) => e.seq)).toEqual([1, 2]);
    expect(sessionForTask(db, newId())).toBeNull();
  });
});
