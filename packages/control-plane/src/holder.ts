import { eq } from "drizzle-orm";
import { leases, tasks } from "@nirvana/db";
import type { Fail, Tx } from "./types.ts";

type Task = typeof tasks.$inferSelect;
type Lease = typeof leases.$inferSelect;

/**
 * The holder guard: the caller must hold the lease it names. The lease is looked up by id and must belong
 * to this task and this worker, be unreleased and unexpired. Lease ids are compared for equality only,
 * never ordered: a task's active lease is whatever the row says, not whichever id sorts last.
 */
export function holder(
  tx: Tx,
  a: { taskId: string; workerId: string; leaseId: string; now: number },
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
  if (lease.expiresAt <= a.now) return { fail: { ok: false, reason: "lease_expired" }, task, lease };
  return { task, lease };
}
