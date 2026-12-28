import { commentId, refuse, timestamp } from "@nirvana/wire";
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
import type { AnnouncementRate } from "../connections";
import { addJob, type Creation, findCreated, getJob, latestContinuation, requireFreePr } from "../jobs";
import type { AskedQuestion, StoredQuestion } from "./types.ts";

const comments = new Map<CommentId, Comment>();
const questions = new Map<JobId, StoredQuestion>();
/** The jobs whose question has its one reply. */
const answered = new Set<JobId>();

function addComment(job: JobId, author: Comment["author"], text: string): Comment {
  const comment: Comment = {
    id: commentId(Bun.randomUUIDv7()),
    job_id: job,
    author,
    text,
    created_at: timestamp(new Date().toISOString()),
  };
  comments.set(comment.id, comment);
  return comment;
}

export function storeQuestion(asked: AskedQuestion): void {
  const { id, created_at } = addComment(asked.job, "agent", asked.question.text);
  questions.set(asked.job, { ...asked, comment: id, createdAt: created_at });
}

export function listQuestions(params: PageParams<CommentId>): QuestionListResult {
  const open = questions.values().filter(({ job }) => !answered.has(job));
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

export function listComments({ job_id: job, ...params }: CommentListParams): CommentListResult {
  getJob(job);
  return pageOf(
    comments.values().filter(({ job_id }) => job_id === job),
    ({ id }) => id,
    params,
  );
}

function questionOf(job: JobId): StoredQuestion {
  const question = questions.get(job);
  if (!question) throw refuse(-32006, "the job has not asked a question");
  return question;
}

/** The reply, and the question that it answers. */
export function findReply(id: CommentId): { readonly reply: Comment; readonly asked: AskedQuestion } {
  const reply = comments.get(id);
  if (reply?.author !== "admin") throw refuse(-32006, "no such reply");
  return { reply, asked: questionOf(reply.job_id) };
}

/** Queues a job that goes on where the one that asked has ended, with its settings. */
function continueJob({ job, agent, pr }: AskedQuestion, reply: CommentId, creation: Creation, rate: AnnouncementRate): JobId {
  const asking = getJob(job);
  const settings = pr ? { ...asking, target_pr: pr, target_branch: null } : asking;
  const draft = { ...settings, required_tags: { ...asking.required_tags, agents: [agent] }, reply_id: reply };
  return addJob(draft, creation, rate).id;
}

export function replyToQuestion({ key, job_id: job, text }: QuestionReplyParams, rate: AnnouncementRate): QuestionReplyResult {
  const creation: Creation = { method: "question_reply", key };
  const created = findCreated(creation);
  if (created?.reply_id) return { reply_id: created.reply_id, job_id: created.id };
  getJob(job);
  const asked = questionOf(job);
  if (answered.has(job)) throw refuse(-32009);
  // Before the reply is stored, because a refused call stores nothing.
  requireFreePr(asked.pr);
  const { id } = addComment(job, "admin", text);
  answered.add(job);
  return { reply_id: id, job_id: continueJob(asked, id, creation, rate) };
}

export function resumeReply({ key, reply_id }: ReplyResumeParams, rate: AnnouncementRate): ReplyResumeResult {
  const creation: Creation = { method: "reply_resume", key };
  const created = findCreated(creation);
  if (created) return { job_id: created.id };
  const { asked } = findReply(reply_id);
  const latest = latestContinuation(reply_id);
  if (latest && latest.status !== "failed" && latest.status !== "cancelled") throw refuse(-32010);
  return { job_id: continueJob(asked, reply_id, creation, rate) };
}
