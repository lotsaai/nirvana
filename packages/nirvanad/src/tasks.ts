import { and, asc, count, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { leases, sessions, tasks, workers } from "@nirvana/db";
import { assertUuidV7, newId, validateBaseRef } from "@nirvana/protocol";
import { expireLease, holder } from "./holder.ts";
import { must } from "./must.ts";
import { IMMEDIATE, readClock, type Clock, type Db, type Fail, type Ok } from "./types.ts";

type Task = typeof tasks.$inferSelect;
type Lease = typeof leases.$inferSelect;

export type CreateTaskInput = {
  /** Optional client-chosen UUID v7: the idempotency key. */
  id?: string;
  title: string;
  prompt: string;
  repo: string;
  baseRef?: string;
  requiredTags?: string[];
  runner?: "claude" | "pi" | "any";
  now?: Clock;
};

export function createTask(db: Db, a: CreateTaskInput): Ok<{ id: string }> | Fail {
  const id = a.id === undefined ? newId() : assertUuidV7(a.id, "task id");
  const base = validateBaseRef(a.baseRef ?? "main");
  if (!base.ok) return { ok: false, reason: "bad_request", detail: `base ref: ${base.reason}` };
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const row = {
      id,
      title: a.title,
      prompt: a.prompt,
      repo: a.repo,
      baseRef: a.baseRef ?? "main",
      requiredTags: a.requiredTags ?? [],
      runner: a.runner ?? ("any" as const),
    };
    const existing = tx.select().from(tasks).where(eq(tasks.id, id)).get();
    if (existing) {
      const same = (Object.keys(row) as (keyof typeof row)[]).every((k) => JSON.stringify(existing[k]) === JSON.stringify(row[k]));
      return same
        ? { ok: true, replay: true, id }
        : ({ ok: false, reason: "conflict", detail: "id exists with a different payload" } as Fail);
    }
    tx.insert(tasks)
      .values({ ...row, createdAt: now, updatedAt: now })
      .run();
    return { ok: true, id };
  }, IMMEDIATE);
}

/** The task, its active lease (if any) and its lease history, oldest first. */
export function getTask(db: Db, id: string): { task: Task; activeLease: Lease | null; leases: Lease[] } | null {
  // One deferred read transaction: both reads see the same snapshot (WAL), so status and leases agree.
  return db.transaction(
    (tx) => {
      const task = tx.select().from(tasks).where(eq(tasks.id, id)).get();
      if (!task) return null;
      const history = tx.select().from(leases).where(eq(leases.taskId, id)).orderBy(asc(leases.createdAt), asc(leases.id)).all();
      return { task, activeLease: history.find((l) => l.releasedAt === null) ?? null, leases: history };
    },
    { behavior: "deferred" },
  );
}

/** Keyset pagination on (created_at, id), oldest first. `after` is the last row of the previous page. */
export function listTasks(db: Db, a: { status?: Task["status"]; limit: number; after?: { createdAt: number; id: string } }): Task[] {
  const where = and(
    a.status ? eq(tasks.status, a.status) : undefined,
    a.after ? or(gt(tasks.createdAt, a.after.createdAt), and(eq(tasks.createdAt, a.after.createdAt), gt(tasks.id, a.after.id))) : undefined,
  );
  return db.select().from(tasks).where(where).orderBy(asc(tasks.createdAt), asc(tasks.id)).limit(a.limit).all();
}

/** The TTL is server configuration: a bad one is a programmer error, not an outcome. */
function assertTtl(ttlMs: number): void {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) throw new RangeError(`ttlMs must be a finite positive number, got ${ttlMs}`);
}

export function claim(
  db: Db,
  a: { taskId: string; workerId: string; ttlMs: number; now?: Clock; maxAttempts?: number },
): Ok<{ leaseId: string; expiresAt: number }> | Fail {
  assertTtl(a.ttlMs);
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const stored = tx.select().from(tasks).where(eq(tasks.id, a.taskId)).get();
    if (!stored) return { ok: false, reason: "no_such_task" } as Fail;
    let t = stored;
    let active = tx
      .select()
      .from(leases)
      .where(and(eq(leases.taskId, a.taskId), isNull(leases.releasedAt)))
      .get();
    // Expiry is decided by the clock, not by the expiry check: a dead lease is recorded before the claim is judged,
    // so any worker, its expired holder included, takes the task as a new attempt (or finds it failed).
    if (active && active.expiresAt <= now) {
      t = { ...t, status: expireLease(tx, t, active.id, now, a.maxAttempts ?? 3) };
      active = undefined;
    }
    if (active && active.workerId === a.workerId && (t.status === "leased" || t.status === "running")) {
      return { ok: true, replay: true, leaseId: active.id, expiresAt: active.expiresAt };
    }
    if (t.status !== "queued") return { ok: false, reason: "not_queued", detail: t.status } as Fail;
    const w = tx.select().from(workers).where(eq(workers.id, a.workerId)).get();
    if (!w || w.status !== "online") return { ok: false, reason: "worker_mismatch", detail: "unknown or offline worker" } as Fail;
    const missing = t.requiredTags.filter((x) => !w.tags.includes(x));
    if (missing.length) return { ok: false, reason: "worker_mismatch", detail: `missing tags ${missing.join(",")}` } as Fail;
    // `any` still needs a worker that can run something.
    const runs = t.runner === "any" ? w.runners.some((r) => r === "claude" || r === "pi") : w.runners.includes(t.runner);
    if (!runs) return { ok: false, reason: "worker_mismatch", detail: `runner ${t.runner}` } as Fail;
    const used = must(
      tx
        .select({ n: count() })
        .from(leases)
        .where(and(eq(leases.workerId, w.id), isNull(leases.releasedAt)))
        .get(),
      "lease count row",
    ).n;
    if (used >= w.capacity.slots) return { ok: false, reason: "no_capacity" } as Fail;
    const leaseId = newId();
    const expiresAt = now + a.ttlMs;
    tx.insert(leases)
      .values({
        id: leaseId,
        taskId: t.id,
        workerId: w.id,
        expiresAt,
        createdAt: now,
        placementReason: { via: "pull", matchedTags: t.requiredTags, runner: t.runner },
      })
      .run();
    tx.update(tasks)
      .set({ status: "leased", attempts: sql`${tasks.attempts} + 1`, updatedAt: now })
      .where(eq(tasks.id, t.id))
      .run();
    return { ok: true, leaseId, expiresAt };
  }, IMMEDIATE);
}

/** Extend a lease. Idempotent and monotonic: a duplicate or reordered renew never shortens it. */
export function renew(
  db: Db,
  a: { taskId: string; workerId: string; leaseId: string; ttlMs: number; now?: Clock; maxAttempts?: number },
): Ok<{ expiresAt: number }> | Fail {
  assertTtl(a.ttlMs);
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const h = holder(tx, { ...a, now, maxAttempts: a.maxAttempts ?? 3 });
    if (h.fail) return h.fail;
    const expiresAt = Math.max(h.lease.expiresAt, now + a.ttlMs);
    tx.update(leases).set({ expiresAt }).where(eq(leases.id, a.leaseId)).run();
    return { ok: true, expiresAt };
  }, IMMEDIATE);
}

/** Cancel a task. A live lease is released (`cancelled`) and its open session becomes `aborted`, all in one transaction. */
export function cancel(db: Db, a: { taskId: string; now?: Clock; maxAttempts?: number }): Ok | Fail {
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const t = tx.select().from(tasks).where(eq(tasks.id, a.taskId)).get();
    if (!t) return { ok: false, reason: "no_such_task" } as Fail;
    if (t.status === "cancelled") return { ok: true, replay: true };
    if (t.status === "done" || t.status === "failed") return { ok: false, reason: "bad_state", detail: t.status } as Fail;
    const active = tx
      .select()
      .from(leases)
      .where(and(eq(leases.taskId, a.taskId), isNull(leases.releasedAt)))
      .get();
    if (active && active.expiresAt <= now) {
      // The lease is dead by the clock: record it; a last attempt has failed, otherwise the task is queued again and
      // the cancel goes on.
      if (expireLease(tx, t, active.id, now, a.maxAttempts ?? 3) === "failed") {
        return { ok: false, reason: "bad_state", detail: "failed" } as Fail;
      }
    } else if (active) {
      tx.update(sessions)
        .set({ status: "aborted" })
        .where(and(eq(sessions.leaseId, active.id), inArray(sessions.status, ["running", "waiting"])))
        .run();
      tx.update(leases).set({ releasedAt: now, releaseReason: "cancelled" }).where(eq(leases.id, active.id)).run();
    }
    tx.update(tasks).set({ status: "cancelled", updatedAt: now }).where(eq(tasks.id, a.taskId)).run();
    return { ok: true };
  }, IMMEDIATE);
}

/**
 * Expire dead leases. Each one is released (`expired`), its open session becomes `interrupted`, and the task is
 * requeued, or failed once its attempts reach `maxAttempts`, all in one transaction. Committed events stay.
 * Idempotent; safe to run from any process.
 */
export function sweep(db: Db, a: { now?: Clock; maxAttempts?: number }): { requeued: string[]; failed: string[] } {
  const max = a.maxAttempts ?? 3;
  return db.transaction((tx) => {
    const now = readClock(a.now);
    const out = { requeued: [] as string[], failed: [] as string[] };
    const dead = tx
      .select()
      .from(leases)
      .where(and(isNull(leases.releasedAt), lte(leases.expiresAt, now)))
      .all();
    for (const l of dead) {
      const t = must(tx.select().from(tasks).where(eq(tasks.id, l.taskId)).get(), "task of an expired lease");
      const next = expireLease(tx, t, l.id, now, max);
      (next === "failed" ? out.failed : out.requeued).push(l.taskId);
    }
    return out;
  }, IMMEDIATE);
}
