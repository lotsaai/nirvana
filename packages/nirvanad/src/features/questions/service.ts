import { and, asc, eq, isNotNull } from "drizzle-orm";
import { missing, type AdminError, type Grant, type Model, type CommentId, type JobId } from "../contract";
import { expireLeases } from "../leases";
import { comments, executions, jobs, type Op } from "../storage";

/** The job execution that ended with a job's question, found through the reply that a job resumes from. */
export function askedBy({ tx }: Pick<Op, "tx">, replyId: CommentId) {
  return tx
    .select({ reply: comments, execution: executions, job: jobs })
    .from(comments)
    .innerJoin(jobs, eq(jobs.id, comments.jobId))
    .innerJoin(executions, and(eq(executions.jobId, jobs.id), isNotNull(executions.result)))
    .where(eq(comments.id, replyId))
    .get();
}

/** What a job that resumes from a reply gets with its claim. */
export function resumeOf(op: Op, replyId: CommentId): NonNullable<Grant["resume"]> {
  const asked = askedBy(op, replyId);
  const result = asked?.execution.result;
  if (!asked || result?.reason !== "input_required") {
    throw new Error(`reply ${replyId} has no question`);
  }
  return {
    reply: { id: replyId, text: asked.reply.text },
    question: result.question,
    agent: result.agent,
    agent_session_id: result.agent_session_id,
    execution_id: result.question.execution_id,
  };
}

const commentView = (c: typeof comments.$inferSelect) => ({
  id: c.id,
  job_id: c.jobId,
  author: c.author,
  text: c.text,
  created_at: c.createdAt,
});

/** The jobs whose question has no reply yet, each with its question. */
export function openQuestions(op: Op): Model["questionList"] {
  expireLeases(op);
  const rows = op.tx
    .select({ comment: comments, title: jobs.title })
    .from(comments)
    .innerJoin(jobs, eq(jobs.id, comments.jobId))
    .where(eq(jobs.status, "input_required"))
    .orderBy(asc(comments.id))
    .all();
  const answered = new Set(rows.filter((r) => r.comment.author === "admin").map((r) => r.comment.jobId));
  return { questions: rows.filter((r) => !answered.has(r.comment.jobId)).map((r) => ({ ...commentView(r.comment), title: r.title })) };
}

export function listComments(op: Op, jobId: JobId): Model["commentList"] | AdminError {
  if (!op.tx.select({ id: jobs.id }).from(jobs).where(eq(jobs.id, jobId)).get()) return missing("job");
  const rows = op.tx.select().from(comments).where(eq(comments.jobId, jobId)).orderBy(asc(comments.id)).all();
  return { comments: rows.map(commentView) };
}
