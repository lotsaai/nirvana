import { and, eq, inArray } from "drizzle-orm";
import { leases, sessions, tasks } from "@nirvana/db";
import type { Fail, Tx } from "./types.ts";

type Task = typeof tasks.$inferSelect;
type Lease = typeof leases.$inferSelect;

/**
 * The holder guard: the caller must hold the lease it names. The lease is looked up by id and must belong
 * to this task and this worker, be unreleased and unexpired. Lease ids are compared for equality only,
 * never ordered: a task's active lease is whatever the row says, not whichever id sorts last.
 * A `lease_expired` answer records the expiry in the caller's transaction, so the answer and the stored state agree
 * and a later backward clock step cannot make the lease live again.
 */
export function holder(
  tx: Tx,
  a: { taskId: string; workerId: string; leaseId: string; now: number; maxAttempts: number },
): { fail: Fail; task?: Task; lease?: Lease } | { fail?: undefined; task: Task; lease: Lease } {
  const task = tx.select().from(tasks).where(eq(tasks.id, a.taskId)).get();
  if (!task) return { fail: { ok: false, reason: "no_such_task" } };
  const lease = tx.select().from(leases).where(eq(leases.id, a.leaseId)).get();
  if (!lease || lease.taskId !== a.taskId || lease.workerId !== a.workerId) {
    return { fail: { ok: false, reason: "stale_lease" }, task };
  }
  if (lease.releasedAt !== null) {
    return { fail: { ok: false, reason: "stale_lease", detail: lease.releaseReason ?? "" }, task, lease };
  }
  if (lease.expiresAt <= a.now) {
    expireLease(tx, task, lease.id, a.now, a.maxAttempts);
    return { fail: { ok: false, reason: "lease_expired" }, task, lease };
  }
  return { task, lease };
}

/**
 * Record one dead lease: released (`expired`), its open session `interrupted`, its task requeued, or failed once its
 * attempts reach `max`. Runs inside the caller's transaction; returns the task's new status.
 */
export function expireLease(tx: Tx, t: Task, leaseId: string, now: number, max: number): "queued" | "failed" {
  tx.update(leases).set({ releasedAt: now, releaseReason: "expired" }).where(eq(leases.id, leaseId)).run();
  tx.update(sessions)
    .set({ status: "interrupted" })
    .where(and(eq(sessions.leaseId, leaseId), inArray(sessions.status, ["running", "waiting"])))
    .run();
  const next = t.attempts >= max ? "failed" : "queued";
  tx.update(tasks).set({ status: next, updatedAt: now }).where(eq(tasks.id, t.id)).run();
  return next;
}
