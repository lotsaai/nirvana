import { refuse } from "@nirvana/wire";
import type {
  Comment,
  CommentId,
  CommentListParams,
  CommentListResult,
  JobId,
  PageParams,
  QuestionListResult,
  QuestionReplyParams,
  QuestionReplyResult,
  ReplyResumeParams,
  ReplyResumeResult,
} from "@nirvana/wire";
import { pageOf } from "../../lib/pages.ts";
import { timestampOf } from "../../lib/time.ts";
import { addJob, type Creation, findCreated, getJob, latestContinuation, requireFreePr } from "../jobs";
import type { ControlRecords, Operation } from "../state";
import type { AskedQuestion, StoredQuestion } from "./types.ts";

function addComment(job: JobId, author: Comment["author"], text: string, { records, identities, now }: Operation): Comment {
  const comment: Comment = { id: identities.newCommentId(), job_id: job, author, text, created_at: timestampOf(now) };
  records.saveComment(comment);
  return comment;
}

export function storeQuestion(asked: AskedQuestion, operation: Operation): void {
  const { id, created_at } = addComment(asked.job, "agent", asked.question.text, operation);
  operation.records.saveQuestion({ ...asked, comment: id, createdAt: created_at, isAnswered: false });
}

export function listQuestions(params: PageParams<CommentId>, { records }: Operation): QuestionListResult {
  const open = records.questions().filter(({ isAnswered }) => !isAnswered);
  const { items, next } = pageOf(open, ({ comment }) => comment, params);
  return {
    items: items.map(({ comment, job, question, createdAt }) => ({
      comment_id: comment,
      job_id: job,
      question_id: question.id,
      text: question.text,
      created_at: createdAt,
    })),
    next,
  };
}

export function listComments({ job_id: job, ...params }: CommentListParams, { records }: Operation): CommentListResult {
  getJob(records, job);
  return pageOf(records.commentsOf(job), ({ id }) => id, params);
}

function questionOf(records: ControlRecords, job: JobId): StoredQuestion {
  const question = records.question(job);
  if (!question) throw refuse(-32006, "the job has not asked a question");
  return question;
}

/** The reply, and the question that it answers. */
export function findReply(records: ControlRecords, id: CommentId): { readonly reply: Comment; readonly asked: AskedQuestion } {
  const reply = records.comment(id);
  if (reply?.author !== "admin") throw refuse(-32006, "no such reply");
  return { reply, asked: questionOf(records, reply.job_id) };
}

/** Queues a job that goes on where the one that asked has ended, with its settings. */
function continueJob({ job, agent, pr }: AskedQuestion, reply: CommentId, creation: Creation, operation: Operation): JobId {
  const asking = getJob(operation.records, job);
  const settings = pr ? { ...asking, target_pr: pr, target_branch: null } : asking;
  const draft = { ...settings, required_tags: { ...asking.required_tags, agents: [agent] }, reply_id: reply };
  return addJob(draft, creation, operation).id;
}

export function replyToQuestion({ key, job_id: job, text }: QuestionReplyParams, operation: Operation): QuestionReplyResult {
  const { records } = operation;
  const creation: Creation = { method: "question_reply", key };
  const created = findCreated(records, creation);
  if (created?.reply_id) return { reply_id: created.reply_id, job_id: created.id };
  getJob(records, job);
  const asked = questionOf(records, job);
  if (asked.isAnswered) throw refuse(-32009);
  // Before the reply is stored, because a refused call stores nothing.
  requireFreePr(records, asked.pr);
  const { id } = addComment(job, "admin", text, operation);
  records.saveQuestion({ ...asked, isAnswered: true });
  return { reply_id: id, job_id: continueJob(asked, id, creation, operation) };
}

export function resumeReply({ key, reply_id }: ReplyResumeParams, operation: Operation): ReplyResumeResult {
  const { records } = operation;
  const creation: Creation = { method: "reply_resume", key };
  const created = findCreated(records, creation);
  if (created) return { job_id: created.id };
  const { asked } = findReply(records, reply_id);
  const latest = latestContinuation(records, reply_id);
  if (latest && latest.status !== "failed" && latest.status !== "cancelled") throw refuse(-32010);
  return { job_id: continueJob(asked, reply_id, creation, operation) };
}
