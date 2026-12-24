import { isDeepStrictEqual } from "node:util";
import { eq } from "drizzle-orm";
import {
  refuse,
  type Held as HeldIds,
  type Model,
  type Result,
  type ExecutionId,
  type LeaseId,
  type WorkerId,
  type CommentId,
} from "../contract";
import { canonicalPr } from "../jobs";
import { expireLeases } from "../leases";
import { askedBy } from "../questions";
import { comments, executions, jobs, leases, type Op } from "../storage";
import { publicationOf } from "./persistence.ts";

// The worker calls that name a lease. The content and the connection have been checked before any of them runs; here
// follow, in the order of section 5.4: ownership, expiry, the repeated finish, the lease, the content checks that need
// the job, and the effect.

type Accepted = Model["accepted"];
type Refused = Model["refused"];
type Held = {
  lease: typeof leases.$inferSelect;
  execution: typeof executions.$inferSelect;
  job: typeof jobs.$inferSelect;
};

const OK: Accepted = Object.freeze({ cancelling: false });

function find({ tx }: Op, workerId: WorkerId, leaseId: LeaseId): Held | null {
  const row = tx
    .select({ lease: leases, execution: executions, job: jobs })
    .from(leases)
    .innerJoin(executions, eq(executions.leaseId, leases.id))
    .innerJoin(jobs, eq(jobs.id, leases.jobId))
    .where(eq(leases.id, leaseId))
    .get();
  return row?.lease.workerId === workerId ? row : null;
}

/** Ownership, with the rule of the call, then expiry, then the rows as the expiry left them. */
function owned(op: Op, workerId: WorkerId, leaseId: LeaseId, allowed: (h: Held) => boolean = () => true): Held | null {
  const h = find(op, workerId, leaseId);
  if (!h || !allowed(h)) return null;
  expireLeases(op);
  return find(op, workerId, leaseId);
}

function leaseRefusal(op: Op, h: Held): Refused | null {
  if (h.lease.releasedAt !== null) return refuse("stale_lease");
  return h.lease.expiresAt <= op.now ? refuse("lease_expired") : null;
}

function extend({ tx, now, settings }: Op, h: Held): number {
  const expiresAt = now + settings.leaseTtl * 1000;
  tx.update(leases).set({ expiresAt }).where(eq(leases.id, h.lease.id)).run();
  return expiresAt;
}

function store({ tx, now }: Op, h: Held, values: Partial<typeof executions.$inferInsert>): void {
  tx.update(executions)
    .set({ ...values, lastActivityAt: now })
    .where(eq(executions.id, h.execution.id))
    .run();
}

const setStatus = ({ tx }: Op, h: Held, status: Held["job"]["status"]) =>
  void tx.update(jobs).set({ status }).where(eq(jobs.id, h.job.id)).run();

export function renew(op: Op, workerId: WorkerId, leaseId: LeaseId): Model["renewed"] | Refused {
  const h = owned(op, workerId, leaseId);
  if (!h) return refuse("no_such_execution");
  if (h.lease.releasedAt !== null) return refuse("stale_lease");
  // Nobody has claimed the job since the lease expired: it has its former status again.
  if (h.job.status === "queued") setStatus(op, h, h.execution.agent === null ? "leased" : "running");
  return { expires_at: extend(op, h), cancelling: h.job.status === "cancelling" };
}

/**
 * Steps 3 to 6 of section 5.4: a report is refused, or it is admitted and has renewed its lease. No report changes
 * anything after the job execution has its result (`settled`).
 */
function admit(op: Op, workerId: WorkerId, held: HeldIds): (Held & { settled: boolean }) | Refused {
  const h = owned(op, workerId, held.lease_id, ({ execution }) => execution.id === held.execution_id);
  if (!h) return refuse("no_such_execution");
  if (h.execution.result !== null) return { ...h, settled: true };
  const refused = leaseRefusal(op, h);
  if (refused) return refused;
  extend(op, h);
  return { ...h, settled: false };
}

const publicationFor = (op: Op, h: Held) => publicationOf(op, h.job.id, h.execution.id);

export function started(op: Op, workerId: WorkerId, held: HeldIds, r: Model["jobStarted"]): Accepted | Refused {
  const h = admit(op, workerId, held);
  if ("refusal" in h) return h;
  const accepted = h.job.requiredTags.agents;
  if (accepted && !accepted.includes(r.agent)) return refuse("bad_request", `the job does not accept the agent ${r.agent}`);
  if (h.settled) return OK;
  const { execution } = h;
  const cancelling = h.job.status === "cancelling";
  if (execution.agent !== null) {
    const same =
      execution.agent === r.agent && execution.agentSessionId === r.agent_session_id && isDeepStrictEqual(execution.workspace, r.workspace);
    return same ? { cancelling } : refuse("bad_request", "the job execution has started another agent session");
  }
  if (publicationFor(op, h)?.commit) return refuse("bad_terminal", "the work of this job has been pushed");
  store(op, h, { agent: r.agent, agentSessionId: r.agent_session_id, workspace: r.workspace });
  if (!cancelling) setStatus(op, h, "running");
  return { cancelling };
}

export function publishing(op: Op, workerId: WorkerId, held: HeldIds): Accepted | Refused {
  const h = admit(op, workerId, held);
  if ("refusal" in h) return h;
  if (h.execution.agent === null) return refuse("bad_terminal", "the agent has not started");
  if (!h.settled && h.execution.publication === null) {
    store(op, h, { publication: "publishing" });
    setStatus(op, h, "publishing");
  }
  return OK;
}

/** `stored`: a job execution whose checkpoint is on R2. */
export function pushed(
  op: Op,
  workerId: WorkerId,
  held: HeldIds,
  r: Model["branchPushed"],
  stored: ExecutionId | null,
): Accepted | Refused {
  const h = admit(op, workerId, held);
  if ("refusal" in h) return h;
  const known = publicationFor(op, h);
  if (known && known.branch === r.branch && known.commit === r.commit) return OK;
  if (h.settled) return refuse("stale_lease");
  if (h.job.status !== "publishing" || !known) return refuse("bad_terminal", "the job is not publishing");
  if (known.commit !== null) return refuse("bad_terminal", `${known.commit} has been pushed to ${known.branch}`);
  if (stored !== known.origin.id) return refuse("bad_terminal", "the checkpoint is not stored");
  store(op, h, { publication: "branch_pushed", branch: r.branch, commit: r.commit });
  return OK;
}

export function published(op: Op, workerId: WorkerId, held: HeldIds, r: Model["jobPublished"]): Accepted | Refused {
  const h = admit(op, workerId, held);
  if ("refusal" in h) return h;
  const known = publicationFor(op, h);
  const confirms = known !== null && known.branch === r.branch && known.commit === r.commit;
  if (confirms && known.pr === r.pr) return OK;
  if (h.settled) return refuse("stale_lease");
  if (h.job.status !== "publishing" || !confirms) return refuse("bad_terminal", "this is not the recorded push");
  if (known.pr !== null) return refuse("bad_terminal", `the work is published in ${known.pr}`);
  store(op, h, { publication: "pr_created", branch: r.branch, commit: r.commit, pr: r.pr });
  return OK;
}

/** Why a result cannot settle the job: the rules Settlement and Cancelled result. */
function resultRefusal(op: Op, h: Held, result: Result, stored: ExecutionId | null): Refused | null {
  const { job, execution } = h;
  if (result.job !== job.id) return refuse("bad_request", "the result names another job");
  if (result.reason === "cancelled" && job.status !== "cancelling") return refuse("bad_terminal", "no cancel was requested");
  if (result.reason === "failed" || result.reason === "cancelled") {
    if (result.agent === null || execution.agent === null) return null; // no recorded agent session to contradict
    const own = result.agent === execution.agent && result.agent_session_id === execution.agentSessionId;
    return own ? null : refuse("bad_request", "the job execution has another agent session");
  }

  const known = publicationFor(op, h);
  if (job.status !== "publishing" || !known) return refuse("bad_terminal", "the job is not publishing");
  const { origin } = known;
  if (stored !== origin.id) return refuse("bad_terminal", "the checkpoint is not stored");
  const question = result.reason === "input_required" ? result.question : null;
  const commit = result.reason === "input_required" ? result.question.commit : result.commit;
  const pr = result.pr === undefined ? null : canonicalPr(result.pr);
  if (known.pr === null) {
    // A question names the commit from which the work continues, also when nothing has changed.
    const changed = question ? commit !== origin.workspace?.baseSha : commit !== undefined;
    if (known.commit !== null || changed || (pr !== null && job.targetPr === null)) {
      return refuse("bad_terminal", "the publication has not been verified");
    }
    if (pr !== job.targetPr) return refuse("bad_request", "the result names another PR");
  } else if (pr !== canonicalPr(known.pr) || commit !== known.commit || (question && question.branch !== known.branch)) {
    return refuse("bad_request", "the result contradicts the verified publication");
  }
  if (result.agent !== origin.agent || result.agent_session_id !== origin.agentSessionId) {
    return refuse("bad_request", "another agent session did the work");
  }
  return question && question.execution_id !== origin.id ? refuse("bad_request", "another job execution asked the question") : null;
}

export function finished(op: Op, workerId: WorkerId, held: HeldIds, result: Result, stored: ExecutionId | null): Accepted | Refused {
  const h = admit(op, workerId, held);
  if ("refusal" in h) return h;
  if (h.settled) return OK;
  const wrong = resultRefusal(op, h, result, stored);
  if (wrong) return wrong;
  store(op, h, { result });
  op.tx.update(leases).set({ releasedAt: op.now, releaseReason: "finished" }).where(eq(leases.id, h.lease.id)).run();
  setStatus(op, h, result.reason);
  if (result.reason === "input_required") {
    op.tx
      .insert(comments)
      .values({ id: op.newId<CommentId>(), jobId: h.job.id, author: "agent", text: result.question.text, createdAt: op.now })
      .run();
  }
  return OK;
}

/** The job execution whose checkpoint the reports of this one depend on. */
export function originOf(op: Op, executionId: ExecutionId): ExecutionId | null {
  const e = op.tx.select({ jobId: executions.jobId }).from(executions).where(eq(executions.id, executionId)).get();
  return e ? (publicationOf(op, e.jobId, executionId)?.origin.id ?? null) : null;
}

/** Checked before the bytes go to R2 and again when R2 has them. */
export function checkpointUpload(op: Op, workerId: WorkerId, held: HeldIds): Accepted | Refused {
  const h = admit(op, workerId, held);
  if ("refusal" in h) return h;
  if (h.settled) return refuse("stale_lease");
  store(op, h, {});
  return OK;
}

/** The checkpoints that this lease gives access to: of the question that it resumes, and of the work that it publishes. */
function readable(op: Op, h: Held): (ExecutionId | null | undefined)[] {
  const asked = h.job.replyId === null ? undefined : askedBy(op, h.job.replyId)?.execution.result;
  return [
    asked?.reason === "input_required" ? asked.question.execution_id : null,
    h.job.status === "publishing" && h.execution.agent === null ? publicationFor(op, h)?.origin.id : null,
  ];
}

export function checkpointRead(op: Op, workerId: WorkerId, held: HeldIds): Accepted | Refused {
  const h = owned(op, workerId, held.lease_id, (known) => readable(op, known).includes(held.execution_id));
  if (!h) return refuse("no_such_execution");
  const refused = leaseRefusal(op, h);
  if (refused) return refused;
  extend(op, h);
  return OK;
}
