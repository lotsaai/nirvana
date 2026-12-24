import { and, eq, inArray, isNull, lte } from "drizzle-orm";
import { jobs, leases, type Op } from "../storage";

/**
 * Apply the expiry of leases. A `leased` or `running` job is queued again and keeps its lease, so that its holder can
 * still renew it. A `cancelling` job is cancelled. A `publishing` job stays as it is.
 */
export function expireLeases({ tx, now }: Op): void {
  const expired = tx
    .select({ leaseId: leases.id, jobId: jobs.id, status: jobs.status })
    .from(leases)
    .innerJoin(jobs, eq(jobs.id, leases.jobId))
    .where(and(isNull(leases.releasedAt), lte(leases.expiresAt, now), inArray(jobs.status, ["leased", "running", "cancelling"])))
    .all();
  for (const e of expired) {
    if (e.status === "cancelling") {
      tx.update(leases).set({ releasedAt: now, releaseReason: "cancelled" }).where(eq(leases.id, e.leaseId)).run();
      tx.update(jobs).set({ status: "cancelled" }).where(eq(jobs.id, e.jobId)).run();
    } else {
      tx.update(jobs).set({ status: "queued" }).where(eq(jobs.id, e.jobId)).run();
    }
  }
}
