import { describe, expect, test } from "bun:test";
import { events, leases, sessions, tasks } from "@nirvana/db";
import { newId, type Json } from "@nirvana/protocol";
import { eq } from "drizzle-orm";
import {
  cancel,
  claim,
  createTask,
  storedFor,
  ingestEvents,
  liveLeasesFor,
  openSession,
  readTranscript,
  sessionForTask,
  sweep,
} from "../src/index.ts";
import { addTask, addWorker, at, memDb, must } from "./helpers.ts";

import type { InEvent } from "../src/index.ts";
/** Event ids by position: `ID[n]` is the id of the n-th event a test makes. */
const ID = Array.from({ length: 20 }, () => newId());
const ev = (from: number, to: number): InEvent[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({ id: must(ID[from + i], "an id"), ts: "t", type: "msg", payload: { i: from + i } }));
const ids = (from: number, to: number) => ev(from, to).map((e) => e.id);
const term = (n: number, status: string, extra: object = {}): InEvent => ({
  id: must(ID[n], "an id"),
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
/** Positions (in `ID`) of a session's stored events, in storage order. */
const stored = (db: ReturnType<typeof memDb>["db"], sessionId: string) =>
  must(readTranscript(db, { sessionId, afterId: null, limit: 1000 }), "the transcript").map((e) => ID.indexOf(e.id));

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
  test("idempotent by id: stored ids are skipped, the rest appended in batch order; the ack names the batch's stored ids", () => {
    const { db, S, ingest } = setup();
    expect(ingest(ev(1, 5), 2)).toMatchObject({ ok: true, ack: ids(1, 5), inserted: 5 });
    expect(ingest(ev(3, 8), 3)).toMatchObject({ ok: true, ack: ids(3, 8), inserted: 3 }); // overlap: stored ids skipped
    expect(ingest(ev(1, 2), 4)).toMatchObject({ ok: true, ack: ids(1, 2), inserted: 0 }); // pure replay
    expect(stored(db, S)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
  test("arrival order is kept, never sorted; a duplicate inside a batch is stored once", () => {
    const { db, S, ingest } = setup();
    expect(ingest([...ev(3, 3), ...ev(1, 1), ...ev(3, 3), ...ev(2, 2)], 2)).toMatchObject({ ack: [ID[3], ID[1], ID[2]], inserted: 3 });
    expect(stored(db, S)).toEqual([3, 1, 2]);
  });
  test("a result settles session, task and lease together; a replay afterwards is still acked, new events are not", () => {
    const { db, T, S, L, ingest } = setup();
    const batch = [...ev(1, 3), term(4, "completed", { n: 1 })];
    expect(ingest(batch, 5)).toMatchObject({ ok: true, ack: ids(1, 4), settled: "completed" });
    expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("done");
    expect(must(db.select().from(leases).where(eq(leases.id, L)).get(), "the database row").releaseReason).toBe("completed");
    const s = must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row");
    expect(s.status).toBe("completed");
    expect(s.result).toMatchObject({ status: "completed", n: 1 });
    expect(ingest(batch, 99999)).toMatchObject({ ok: true, ack: ids(1, 4), inserted: 0 }); // lost ack, resent after release
    expect(ingest(ev(5, 5), 6)).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(stored(db, S)).toEqual([1, 2, 3, 4]);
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
    expect(r).toMatchObject({ ok: true, ack: ids(1, 3), inserted: 3 });
    expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("done");
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe("completed");
    expect(stored(db, S)).toEqual([1, 2, 3]);
  });
  test("#5 an invalid terminal payload is bad_terminal and nothing from the batch is committed", () => {
    const payloads: Json[] = [{ status: "banana" }, {}, null, "completed", { status: "waiting" }];
    for (const payload of payloads) {
      const { db, T, S, ingest } = setup();
      const r = ingest([...ev(1, 2), { id: must(ID[3], "an id"), ts: "t", type: "result", payload }], 2);
      expect(r).toMatchObject({ ok: false, reason: "bad_terminal" });
      expect(db.select().from(events).all()).toEqual([]);
      expect(db.select().from(sessions).where(eq(sessions.id, S)).get()).toMatchObject({ status: "running" });
      expect(must(db.select().from(tasks).where(eq(tasks.id, T)).get(), "the database row").status).toBe("running");
      // the worker fixes its result and resends
      expect(ingest([...ev(1, 2), term(3, "completed")], 3)).toMatchObject({ ok: true, ack: ids(1, 3) });
    }
  });
  test("nothing is stored after a stored result, even under new ids", () => {
    const { db, S, ingest } = setup();
    ingest([term(1, "completed")], 2);
    expect(ingest([...ev(1, 1), term(2, "failed")], 3)).toMatchObject({ ok: false, reason: "stale_lease" });
    expect(stored(db, S)).toEqual([1]);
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
    expect(stored(db, S)).toEqual([1, 2, 3]);
    expect(must(db.select().from(sessions).where(eq(sessions.id, S)).get(), "the database row").status).toBe("aborted");
  });
  test("an id stored under another session is bad_frame: nothing stored or acked; a same-session resend is still acked", () => {
    const { db, w, T, S, ingest } = setup();
    ingest(ev(1, 1), 2); // A = ID[1] stored under S
    sweep(db, { now: at(5000) });
    const L2 = (claim(db, { taskId: T, workerId: w, ttlMs: 1000, now: at(5001) }) as { leaseId: string }).leaseId;
    const S2 = newId();
    openSession(db, { sessionId: S2, taskId: T, workerId: w, leaseId: L2, runner: "claude", now: at(5002) });
    expect(ingest(ev(1, 2), 5003, { lease: L2, session: S2 })).toEqual({ ok: false, reason: "bad_frame" });
    expect(stored(db, S2)).toEqual([]);
    expect(stored(db, S)).toEqual([1]);
    expect(ingest(ev(3, 3), 5004, { lease: L2, session: S2 })).toMatchObject({ ok: true, ack: ids(3, 3), inserted: 1 });
    expect(ingest(ev(3, 4), 5005, { lease: L2, session: S2 })).toMatchObject({ ok: true, ack: ids(3, 4), inserted: 1 });
    expect(stored(db, S2)).toEqual([3, 4]);
  });
});

describe("reads", () => {
  test("#10 stored ids are scoped to the worker's own sessions and to the ids it listed", () => {
    const { db, w, w2, S, ingest } = setup();
    ingest(ev(1, 4), 2);
    const other = newId();
    expect(
      storedFor(db, {
        workerId: w,
        sessions: [
          { session_id: S, unacked: [ID[2], ID[9], ID[4]].map((x) => must(x, "an id")) },
          { session_id: other, unacked: [] },
        ],
      }),
    ).toEqual({
      [S]: ids(2, 2).concat(ids(4, 4)),
    });
    expect(storedFor(db, { workerId: w, sessions: [{ session_id: S, unacked: [] }] })).toEqual({ [S]: [] });
    expect(storedFor(db, { workerId: w2, sessions: [{ session_id: S, unacked: ids(1, 4) }] })).toEqual({});
    expect(storedFor(db, { workerId: w, sessions: [] })).toEqual({});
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
  test("#14 a task resolves to its latest session; a reader resumes after an event id of the session", () => {
    const { db, w, T, S, ingest } = setup();
    ingest(ev(1, 5), 2);
    sweep(db, { now: at(5000) });
    const L2 = (claim(db, { taskId: T, workerId: w, ttlMs: 1000, now: at(5001) }) as { leaseId: string }).leaseId;
    const S2 = newId();
    openSession(db, { sessionId: S2, taskId: T, workerId: w, leaseId: L2, runner: "claude", now: at(5002) });
    ingest(ev(6, 7), 5003, { lease: L2, session: S2 });
    expect(must(sessionForTask(db, T), "sessionForTask(db, T)").id).toBe(S2);
    expect(stored(db, S2)).toEqual([6, 7]);
    expect(readTranscript(db, { sessionId: S, afterId: must(ID[3], "an id"), limit: 100 })?.map((e) => e.id)).toEqual(ids(4, 5));
    expect(readTranscript(db, { sessionId: S, afterId: null, limit: 2 })?.map((e) => e.id)).toEqual(ids(1, 2));
    expect(readTranscript(db, { sessionId: S2, afterId: must(ID[3], "an id"), limit: 100 })).toBeNull(); // not an event of S2
    expect(sessionForTask(db, newId())).toBeNull();
  });
});
