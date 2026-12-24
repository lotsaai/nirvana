import { and, asc, desc, eq, gt, isNotNull, isNull, notInArray } from "drizzle-orm";
import {
  conflict,
  missing,
  type AdminError,
  TERMINAL_STATUS,
  type Grant,
  type JobStatus,
  type Model,
  type CommentId,
  type JobId,
  type WorkerId,
} from "../contract";
import { expireLeases } from "../leases";
import { askedBy } from "../questions";
import { comments, executions, jobs, leases, type Op } from "../storage";

// What an admin does with jobs. Each is one atomic operation and applies the expiry of leases before it reads anything.

type CreatedJob = Model["createdJob"];
type NewJob = Omit<typeof jobs.$inferInsert, "id" | "status" | "createdAt" | "key">;

export const jobSpec = (j: typeof jobs.$inferSelect): Grant["job"] => ({
  id: j.id,
  title: j.title,
  prompt: j.prompt,
  repo: j.repo,
  base_ref: j.baseRef,
  target_pr: j.targetPr,
  target_branch: j.targetBranch,
  required_tags: j.requiredTags,
  priority: j.priority,
  weight: j.weight,
  idle_timeout: j.idleTimeout,
});

const jobRow = ({ tx }: Op, id: JobId) => tx.select().from(jobs).where(eq(jobs.id, id)).get();
const jobView = (j: typeof jobs.$inferSelect): Model["jobList"]["jobs"][number] => ({
  ...jobSpec(j),
  key: j.key,
  reply_id: j.replyId,
  status: j.status,
  created_at: j.createdAt,
});

function byKey({ tx }: Op, key: string | undefined): CreatedJob | null {
  if (key === undefined) return null;
  const j = tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.key, key)).get();
  return j ? { id: j.id, created: false } : null;
}

/** One spelling for each PR: forges ignore the case of owner and repository, and serve pages below the PR's address. */
export function canonicalPr(address: string): string {
  const { protocol, host, pathname } = new URL(address);
  const [path = pathname] = /^\/.+?\/pulls?\/\d+/u.exec(pathname) ?? [pathname.replace(/\/+$/u, "")];
  return `${protocol}//${host.replace(/^www\./u, "")}${path}`.toLowerCase();
}

/** The job of this PR that has not ended, if there is one: it names the PR, or it has published its work in it. */
function occupied({ tx }: Op, pr: string | null | undefined): AdminError | null {
  if (!pr) return null;
  const active = notInArray(jobs.status, [...TERMINAL_STATUS]);
  const j =
    tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.targetPr, pr), active))
      .get() ??
    tx
      .select({ id: jobs.id, pr: executions.pr })
      .from(executions)
      .innerJoin(jobs, eq(jobs.id, executions.jobId))
      .where(and(isNotNull(executions.pr), active))
      .all()
      .find((e) => e.pr !== null && canonicalPr(e.pr) === pr);
  return j ? conflict(`the PR already has the job ${j.id}, which has not ended`, j.id) : null;
}

/** Whether this PR is a draft that a job has opened for its question. The first job that completes marks it ready. */
export function isQuestionDraft({ tx }: Op, pr: string): boolean {
  const opened = tx
    .select({ pr: executions.pr })
    .from(executions)
    .innerJoin(jobs, eq(jobs.id, executions.jobId))
    .where(and(eq(jobs.status, "input_required"), isNull(jobs.targetPr), isNotNull(executions.pr)))
    .all();
  if (!opened.some((e) => e.pr !== null && canonicalPr(e.pr) === pr)) return false;
  const completed = and(eq(jobs.targetPr, pr), eq(jobs.status, "completed"));
  return tx.select({ id: jobs.id }).from(jobs).where(completed).limit(1).get() === undefined;
}

function insert(op: Op, key: string | undefined, job: NewJob): CreatedJob {
  const id = op.newId<JobId>();
  op.tx
    .insert(jobs)
    .values({ ...job, id, key: key ?? null, createdAt: op.now })
    .run();
  return { id, created: true };
}

export function createJob(op: Op, r: Model["createJob"]): CreatedJob | AdminError {
  const existing = byKey(op, r.key);
  if (existing) return existing;
  expireLeases(op);
  const targetPr = "target_pr" in r ? canonicalPr(r.target_pr) : null;
  return (
    occupied(op, targetPr) ??
    insert(op, r.key, {
      title: r.title,
      prompt: r.prompt,
      repo: r.repo,
      baseRef: r.base_ref ?? null,
      targetPr,
      targetBranch: "target_branch" in r ? r.target_branch : null,
      requiredTags: r.required_tags,
      priority: r.priority,
      weight: r.weight,
      idleTimeout: r.idle_timeout,
    })
  );
}

/** The job that continues the agent session of the job that asked: on its PR, and only with its agent. */
function insertResuming(op: Op, key: string | undefined, replyId: CommentId): CreatedJob | AdminError {
  const asked = askedBy(op, replyId);
  const result = asked?.execution.result;
  if (!asked || result?.reason !== "input_required" || result.agent === null) throw new Error(`reply ${replyId} has no question`);
  const { job } = asked;
  const targetPr = result.pr ? canonicalPr(result.pr) : job.targetPr;
  return (
    occupied(op, targetPr) ??
    insert(op, key, {
      title: job.title,
      prompt: job.prompt,
      repo: job.repo,
      baseRef: job.baseRef,
      targetPr,
      targetBranch: targetPr === null ? job.targetBranch : null,
      requiredTags: { ...job.requiredTags, agents: [result.agent] },
      priority: job.priority,
      weight: job.weight,
      idleTimeout: job.idleTimeout,
      replyId,
    })
  );
}

export function reply(op: Op, jobId: JobId, r: Model["replyCall"]): Model["createdReply"] | AdminError {
  const existing = byKey(op, r.key);
  if (existing) return existing;
  expireLeases(op);
  const job = jobRow(op, jobId);
  if (!job) return missing("job");
  if (job.status !== "input_required") return conflict("the job has not asked a question");
  const answered = op.tx
    .select({ id: comments.id })
    .from(comments)
    .where(and(eq(comments.jobId, jobId), eq(comments.author, "admin")))
    .get();
  if (answered) return conflict("the question has been answered");
  // Checked before the reply is stored: a refusal leaves no comment behind.
  const last = op.tx.select().from(executions).where(eq(executions.jobId, jobId)).orderBy(desc(executions.id)).limit(1).get()?.result;
  const pr = last?.reason === "input_required" ? last.pr : undefined;
  const busy = occupied(op, pr ? canonicalPr(pr) : job.targetPr);
  if (busy) return busy;
  const replyId = op.newId<CommentId>();
  op.tx.insert(comments).values({ id: replyId, jobId, author: "admin", text: r.text, createdAt: op.now }).run();
  const created = insertResuming(op, r.key, replyId);
  return !("created" in created) ? created : { ...created, reply_id: replyId };
}

export function resumeAgain(op: Op, replyId: CommentId, key: string | undefined): CreatedJob | AdminError {
  const existing = byKey(op, key);
  if (existing) return existing;
  expireLeases(op);
  const c = op.tx.select().from(comments).where(eq(comments.id, replyId)).get();
  if (!c || c.author !== "admin") return missing("reply");
  const last = op.tx.select().from(jobs).where(eq(jobs.replyId, replyId)).orderBy(desc(jobs.id)).limit(1).get();
  if (last && last.status !== "failed" && last.status !== "cancelled") {
    return conflict(`the job ${last.id} that resumed from this reply is ${last.status}`, last.id);
  }
  return insertResuming(op, key, replyId);
}

export function getJob(op: Op, id: JobId): Model["jobDetail"] | AdminError {
  expireLeases(op);
  const job = jobRow(op, id);
  if (!job) return missing("job");
  const attempts = op.tx
    .select({ execution: executions, lease: leases })
    .from(executions)
    .innerJoin(leases, eq(leases.id, executions.leaseId))
    .where(eq(executions.jobId, id))
    .orderBy(asc(executions.id))
    .all();
  return {
    job: jobView(job),
    executions: attempts.map(({ execution: e, lease: l }) => ({
      id: e.id,
      worker_id: e.workerId,
      agent: e.agent,
      agent_session_id: e.agentSessionId,
      last_activity_at: e.lastActivityAt,
      workspace: e.workspace,
      publication: e.publication,
      branch: e.branch,
      commit: e.commit,
      pr: e.pr,
      result: e.result,
      created_at: e.createdAt,
      lease: { id: l.id, expires_at: l.expiresAt, released_at: l.releasedAt, release_reason: l.releaseReason },
    })),
  };
}

export function listJobs(op: Op, r: Model["jobQuery"]): Model["jobList"] {
  expireLeases(op);
  const limit = r.limit ?? 50;
  const rows = op.tx
    .select()
    .from(jobs)
    .where(and(r.status ? eq(jobs.status, r.status) : undefined, r.after ? gt(jobs.id, r.after) : undefined))
    .orderBy(asc(jobs.id))
    .limit(limit)
    .all();
  return { jobs: rows.map(jobView), next: rows.length === limit ? (rows.at(-1)?.id ?? null) : null };
}

/** `holder` is set when the job has just become `cancelling`. */
export function cancelJob(op: Op, id: JobId): { status: JobStatus; changed: boolean; holder?: WorkerId } | AdminError {
  expireLeases(op);
  const job = jobRow(op, id);
  if (!job) return missing("job");
  const lease = op.tx
    .select()
    .from(leases)
    .where(and(eq(leases.jobId, id), isNull(leases.releasedAt)))
    .get();
  if (job.status === "queued") {
    if (lease) op.tx.update(leases).set({ releasedAt: op.now, releaseReason: "cancelled" }).where(eq(leases.id, lease.id)).run();
    op.tx.update(jobs).set({ status: "cancelled" }).where(eq(jobs.id, id)).run();
    return { status: "cancelled", changed: true };
  }
  if (lease && (job.status === "leased" || job.status === "running")) {
    op.tx.update(jobs).set({ status: "cancelling" }).where(eq(jobs.id, id)).run();
    return { status: "cancelling", changed: true, holder: lease.workerId };
  }
  return { status: job.status, changed: false };
}

export function deleteJob(op: Op, id: JobId): { deleted: JobId } | AdminError {
  expireLeases(op);
  const job = jobRow(op, id);
  if (!job) return missing("job");
  const claimed = op.tx.select({ id: leases.id }).from(leases).where(eq(leases.jobId, id)).limit(1).get();
  if (job.status !== "queued" || claimed) return conflict("only a queued job that was never claimed can be deleted");
  op.tx.delete(jobs).where(eq(jobs.id, id)).run();
  return { deleted: id };
}

export const anyQueued = ({ tx }: Op): boolean =>
  tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.status, "queued")).limit(1).get() !== undefined;
