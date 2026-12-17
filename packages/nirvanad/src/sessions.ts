import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { events, leases, sessions, tasks, workers } from "@nirvana/db";
import { assertUuidV7, newId, type Json } from "@nirvana/protocol";
import { holder } from "./holder.ts";
import { IMMEDIATE, readClock, type Clock, type Db, type Fail, type Ok } from "./types.ts";

export type InEvent = { seq: number; ts: string; type: string; payload: Json };

const TERMINAL = ["completed", "failed", "aborted"] as const;
type Terminal = (typeof TERMINAL)[number];
const terminalStatus = (payload: Json): Terminal | null => {
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  const s = payload.status;
  return TERMINAL.find((t) => t === s) ?? null;
};

/**
 * Open a session for a lease. Idempotent by session id, but the holder guard (task, worker, live lease) runs on
 * every call including a replay: a replay naming another task, worker or lease is a `conflict`, and one after the
 * lease was swept is `stale_lease`. The first open moves the task from `leased` to `running`.
 */
export function openSession(
  db: Db,
  a: { sessionId: string; taskId: string; workerId: string; leaseId: string; runner: "claude" | "pi"; workspace?: Json; now?: Clock; maxAttempts?: number },
): Ok | Fail {
  assertUuidV7(a.sessionId, "session id");
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const ex = tx.select().from(sessions).where(eq(sessions.id, a.sessionId)).get();
    if (ex && (ex.leaseId !== a.leaseId || ex.workerId !== a.workerId || ex.taskId !== a.taskId)) {
      return { ok: false, reason: "conflict", detail: "session belongs to another task, worker or lease" } as Fail;
    }
    const h = holder(tx, { taskId: a.taskId, workerId: a.workerId, leaseId: a.leaseId, now, maxAttempts: a.maxAttempts ?? 3 });
    if (h.fail) return h.fail;
    if (ex) return { ok: true, replay: true };
    // The session's runner must be the one the task asks for, and for `any` one the worker advertised.
    if (h.task.runner !== "any" && a.runner !== h.task.runner) {
      return { ok: false, reason: "bad_request", detail: `task runs on ${h.task.runner}, not ${a.runner}` } as Fail;
    }
    const w = tx.select().from(workers).where(eq(workers.id, a.workerId)).get();
    if (w && !w.runners.includes(a.runner)) {
      return { ok: false, reason: "bad_request", detail: `worker does not run ${a.runner}` } as Fail;
    }
    // One session per lease (UNIQUE lease_id): a second session id for the same lease is a conflict, not a crash.
    if (tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.leaseId, a.leaseId)).get()) {
      return { ok: false, reason: "conflict", detail: "lease already has a session" } as Fail;
    }
    tx.insert(sessions)
      .values({
        id: a.sessionId,
        taskId: a.taskId,
        leaseId: a.leaseId,
        workerId: a.workerId,
        runner: a.runner,
        workspace: a.workspace ?? null,
        lastActivityAt: now,
        createdAt: now,
      })
      .run();
    if (h.task.status === "leased") tx.update(tasks).set({ status: "running", updatedAt: now }).where(eq(tasks.id, a.taskId)).run();
    return { ok: true };
  }, IMMEDIATE);
}

/**
 * Append a worker's events. Idempotent by (session, seq); only the contiguous prefix is taken, and it is cut after
 * the first `result` item: that single terminal item settles session, lease and task in the same transaction, and
 * nothing after it is ever stored. An invalid terminal payload is `bad_terminal` with nothing from the batch committed.
 * Returns the cumulative cursor to ack.
 */
export function ingestEvents(
  db: Db,
  a: { sessionId: string; workerId: string; leaseId: string; events: InEvent[]; now?: Clock; maxAttempts?: number },
): Ok<{ ack: number; inserted: number; settled?: Terminal }> | Fail {
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const s = tx.select().from(sessions).where(eq(sessions.id, a.sessionId)).get();
    if (!s) return { ok: false, reason: "no_such_session" } as Fail;
    if (s.workerId !== a.workerId || s.leaseId !== a.leaseId) return { ok: false, reason: "stale_lease" } as Fail;
    let cur = s.lastEventSeq;
    const fresh = a.events.filter((e) => e.seq > cur).sort((x, y) => x.seq - y.seq);
    // Pure replay: ack the cursor even after the lease was released (a lost ack, resent after the result landed).
    if (!fresh.length) return { ok: true, ack: cur, inserted: 0 };
    const h = holder(tx, { taskId: s.taskId, workerId: a.workerId, leaseId: a.leaseId, now, maxAttempts: a.maxAttempts ?? 3 });
    if (h.fail) return h.fail;
    if (s.status !== "running") return { ok: false, reason: "stale_lease", detail: s.status } as Fail;
    const todo: InEvent[] = [];
    let want = cur + 1;
    for (const e of fresh) {
      if (e.seq < want) continue; // a duplicate inside the batch: dropped
      if (e.seq > want) break; // a gap: nothing past it is taken; the cursor tells the worker where to resume
      todo.push(e);
      want++;
      if (e.type === "result") break; // nothing after the first terminal item
    }
    const term = todo.find((e) => e.type === "result");
    const status = term ? terminalStatus(term.payload) : null;
    if (term && !status) return { ok: false, reason: "bad_terminal" } as Fail;
    for (const e of todo) {
      tx.insert(events).values({ id: newId(), sessionId: s.id, seq: e.seq, type: e.type, ts: e.ts, payload: e.payload }).run();
      cur = e.seq;
    }
    tx.update(sessions).set({ lastEventSeq: cur, lastActivityAt: now }).where(eq(sessions.id, s.id)).run();
    if (term && status) {
      const done = status === "completed";
      tx.update(sessions).set({ status, result: term.payload }).where(eq(sessions.id, s.id)).run();
      tx.update(leases)
        .set({ releasedAt: now, releaseReason: done ? "completed" : "failed" })
        .where(eq(leases.id, a.leaseId))
        .run();
      tx.update(tasks)
        .set({ status: done ? "done" : "failed", updatedAt: now })
        .where(eq(tasks.id, s.taskId))
        .run();
      return { ok: true, ack: cur, inserted: todo.length, settled: status };
    }
    return { ok: true, ack: cur, inserted: todo.length };
  }, IMMEDIATE);
}

/** The cursor of each named session that this worker owns. Another worker's sessions are not revealed, not even as absent. */
export function cursorsFor(db: Db, a: { workerId: string; sessionIds: string[] }): Record<string, number> {
  if (!a.sessionIds.length) return {};
  const rows = db
    .select({ id: sessions.id, seq: sessions.lastEventSeq })
    .from(sessions)
    .where(and(eq(sessions.workerId, a.workerId), inArray(sessions.id, a.sessionIds)))
    .all();
  return Object.fromEntries(rows.map((r) => [r.id, r.seq]));
}

/** Unexpired, unreleased leases of a worker, with the task and the session if one was opened. Read at `now`. */
export function liveLeasesFor(db: Db, a: { workerId: string; now?: Clock }) {
  const now = readClock(a.now);
  // One deferred read transaction so the lease, task and session rows agree.
  return db.transaction(
    (tx) => {
      const rows = tx
        .select({ lease: leases, task: tasks })
        .from(leases)
        .innerJoin(tasks, eq(tasks.id, leases.taskId))
        .where(and(eq(leases.workerId, a.workerId), isNull(leases.releasedAt), gt(leases.expiresAt, now)))
        .orderBy(asc(leases.createdAt), asc(leases.id))
        .all();
      return rows.map(({ lease, task }) => ({
        leaseId: lease.id,
        expiresAt: lease.expiresAt,
        task,
        sessionId: tx.select({ id: sessions.id }).from(sessions).where(eq(sessions.leaseId, lease.id)).get()?.id ?? null,
      }));
    },
    { behavior: "deferred" },
  );
}

/** The task's latest session (by creation time; a requeued task has several). */
export function sessionForTask(db: Db, taskId: string): typeof sessions.$inferSelect | null {
  return db.select().from(sessions).where(eq(sessions.taskId, taskId)).orderBy(desc(sessions.createdAt), desc(sessions.id)).get() ?? null;
}

export function getSession(db: Db, sessionId: string): typeof sessions.$inferSelect | null {
  return db.select().from(sessions).where(eq(sessions.id, sessionId)).get() ?? null;
}

/** Events of one session after `afterSeq`, in seq order (never by id). */
export function readTranscript(db: Db, a: { sessionId: string; afterSeq: number; limit: number }) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.sessionId, a.sessionId), gt(events.seq, a.afterSeq)))
    .orderBy(asc(events.seq))
    .limit(a.limit)
    .all();
}
