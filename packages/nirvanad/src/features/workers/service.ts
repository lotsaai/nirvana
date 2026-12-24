import { and, asc, gt, isNull } from "drizzle-orm";
import type { Model, WorkerId } from "../contract";
import { expireLeases } from "../leases";
import { leases, workers, type Op } from "../storage";

export function addWorker(op: Op, host: string, tokenHash: string): { id: WorkerId } {
  const id = op.newId<WorkerId>();
  op.tx.insert(workers).values({ id, host, token: tokenHash }).run();
  return { id };
}

export function listWorkers(op: Op, isActive: (workerId: WorkerId) => boolean): Model["workerList"] {
  expireLeases(op);
  const held = op.tx
    .select()
    .from(leases)
    .where(and(isNull(leases.releasedAt), gt(leases.expiresAt, op.now)))
    .orderBy(asc(leases.id))
    .all();
  return {
    workers: op.tx
      .select()
      .from(workers)
      .orderBy(asc(workers.id))
      .all()
      .map((w) => ({
        id: w.id,
        host: w.host,
        active: isActive(w.id),
        version: w.version,
        tags: w.tags,
        capacity: w.capacity,
        jobs: held.filter((l) => l.workerId === w.id).map((l) => l.jobId),
      })),
  };
}
