import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  refuse,
  type Grant,
  type Model,
  type RequiredTags,
  type WorkerTags,
  type JobId,
  type WorkerId,
  type ExecutionId,
  type LeaseId,
} from "../contract";
import { publicationOf } from "../executions";
import { isQuestionDraft, jobSpec } from "../jobs";
import { expireLeases } from "../leases";
import { resumeOf } from "../questions";
import { executions, jobs, leases, type Op } from "../storage";

type Role = NonNullable<WorkerTags["role"]>;
type Candidate = Pick<typeof jobs.$inferSelect, "id" | "priority" | "weight">;

const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Priority first, then the worker's role, then the id. */
function compareFor(role: Role): (a: Candidate, b: Candidate) => number {
  const byWeight = role === "heavy" ? -1 : role === "light" ? 1 : 0;
  return (a, b) => b.priority - a.priority || byWeight * (a.weight - b.weight) || byId(a.id, b.id);
}

/** Walk the ordered jobs. One that does not fit blocks everything after it, except for a `light` worker. */
function selectJobs<T extends Candidate>(ordered: T[], slots: number, role: Role): T[] {
  const chosen: T[] = [];
  let left = slots;
  for (const job of ordered) {
    if (job.weight <= left) {
      chosen.push(job);
      left -= job.weight;
    } else if (role !== "light") break;
    if (left === 0) break;
  }
  return chosen;
}

function matches(required: RequiredTags, tags: WorkerTags): boolean {
  const has: { [tag: string]: string[] } = {
    os: [tags.os],
    arch: [tags.arch],
    agents: tags.agents,
    type: [tags.type],
    gpu: tags.gpu === undefined ? [] : [tags.gpu],
    role: [tags.role ?? "neutral"],
  };
  return Object.entries(required).every(([tag, accepted]) => accepted.some((v) => has[tag]?.includes(v)));
}

/** What a replacement is told of the publication that it completes. */
function recoveryOf(op: Op, c: { id: JobId; status: string; lastExecution: ExecutionId | null }): Grant["publishing"] {
  if (c.status !== "publishing" || c.lastExecution === null) return undefined;
  const known = publicationOf(op, c.id, c.lastExecution);
  if (!known) throw new Error(`job ${c.id} is publishing, but no work of it is`);
  const { origin, step, branch, commit, pr } = known;
  return {
    execution_id: origin.id,
    publication: step,
    ...(branch === null ? {} : { branch }),
    ...(commit === null ? {} : { commit }),
    ...(pr === null ? {} : { pr }),
  };
}

/** `lease_acquire`: everything the queue knows about the worker is in the request. */
export function acquire(op: Op, workerId: WorkerId, r: Model["leaseAcquire"]): Model["acquired"] | Model["refused"] {
  const { tx, now, settings } = op;
  const held = new Set(r.execution_ids);
  const own = tx
    .select({ id: executions.id })
    .from(executions)
    // One parameter: a query of a Durable Object binds at most 100.
    .where(and(eq(executions.workerId, workerId), sql`${executions.id} IN (SELECT value FROM json_each(${JSON.stringify([...held])}))`))
    .all();
  if (own.length < held.size) return refuse("no_such_execution");
  expireLeases(op);
  const role = r.tags.role ?? "neutral";
  // The unreleased lease of a claimable job is its last attempt's, and it has expired.
  const open = tx
    .select({
      id: jobs.id,
      status: jobs.status,
      priority: jobs.priority,
      weight: jobs.weight,
      requiredTags: jobs.requiredTags,
      leaseId: leases.id,
      expiresAt: leases.expiresAt,
      lastExecution: executions.id,
    })
    .from(jobs)
    .leftJoin(leases, and(eq(leases.jobId, jobs.id), isNull(leases.releasedAt)))
    .leftJoin(executions, eq(executions.leaseId, leases.id))
    .where(inArray(jobs.status, ["queued", "publishing"]))
    .all();
  const claimable = open
    .filter(
      (j) =>
        (j.status === "queued" || (j.expiresAt !== null && j.expiresAt <= now)) &&
        j.weight <= r.capacity &&
        matches(j.requiredTags, r.tags) &&
        !(j.lastExecution !== null && held.has(j.lastExecution)),
    )
    .sort(compareFor(role));

  const granted: Grant[] = [];
  for (const c of selectJobs(claimable, r.slots, role)) {
    const publishing = recoveryOf(op, c);
    if (c.leaseId !== null) {
      tx.update(leases).set({ releasedAt: now, releaseReason: "reassigned" }).where(eq(leases.id, c.leaseId)).run();
    }
    const leaseId = op.newId<LeaseId>();
    const executionId = op.newId<ExecutionId>();
    const expiresAt = now + settings.leaseTtl * 1000;
    tx.insert(leases).values({ id: leaseId, jobId: c.id, workerId, expiresAt, createdAt: now }).run();
    tx.insert(executions).values({ id: executionId, jobId: c.id, workerId, leaseId, lastActivityAt: now, createdAt: now }).run();
    if (c.status === "queued") tx.update(jobs).set({ status: "leased" }).where(eq(jobs.id, c.id)).run();
    const job = tx.select().from(jobs).where(eq(jobs.id, c.id)).get();
    if (!job) throw new Error(`job ${c.id} disappeared inside its transaction`);
    granted.push({
      lease_id: leaseId,
      execution_id: executionId,
      expires_at: expiresAt,
      job: jobSpec(job),
      ...(job.replyId === null ? {} : { resume: resumeOf(op, job.replyId) }),
      ...(publishing === undefined ? {} : { publishing }),
      ...(job.targetPr !== null && isQuestionDraft(op, job.targetPr) ? { question_draft: true as const } : {}),
    });
  }
  return { lease_ttl: settings.leaseTtl, notify_interval: settings.notifyInterval, leases: granted };
}
