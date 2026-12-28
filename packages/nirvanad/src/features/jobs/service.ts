import { jobId, refuse, refusePrConflict, timestamp } from "@nirvana/wire";
import type {
  CommentId,
  IdempotencyKey,
  Job,
  JobCreateParams,
  JobCreateResult,
  JobId,
  JobListResult,
  JobStatus,
  JobTarget,
  PageParams,
  PullRequestUrl,
} from "@nirvana/wire";
import { compareIds, pageOf } from "../../lib/pages.ts";
import { type AnnouncementRate, announceJob } from "../connections";
import type { Creation, CreationMethod, JobDraft } from "./types.ts";

const jobs = new Map<JobId, Job>();
/** The jobs that have not ended, which are few among all that are kept. */
const unfinished = new Map<JobId, Job>();
const creations = new Map<IdempotencyKey, { readonly method: CreationMethod; readonly job: JobId }>();

const hasEnded = ({ status }: Job): boolean =>
  status === "completed" || status === "failed" || status === "cancelled" || status === "input_required";

function save(job: Job): Job {
  jobs.set(job.id, job);
  if (hasEnded(job)) unfinished.delete(job.id);
  else unfinished.set(job.id, job);
  return job;
}

export function getJob(id: JobId): Job {
  const job = jobs.get(id);
  if (!job) throw refuse(-32006, "no such job");
  return job;
}

export const listJobs = (params: PageParams<JobId>): JobListResult => pageOf(jobs.values(), ({ id }) => id, params);

export const unfinishedJobs = (): Iterable<Job> => unfinished.values();

export const setJobStatus = (id: JobId, status: JobStatus): Job => save({ ...getJob(id), status });

/** Another job that works on this PR and has not ended. */
export const jobOnPr = (pr: PullRequestUrl, except?: JobId): Job | undefined =>
  unfinished.values().find(({ id, target_pr }) => target_pr === pr && id !== except);

/** The job that last resumed from this reply, unless it was deleted. */
export const latestContinuation = (reply: CommentId): Job | undefined =>
  [...jobs.values()]
    .filter(({ reply_id }) => reply_id === reply)
    .toSorted((a, b) => compareIds(a.id, b.id))
    .at(-1);

/** The job that a call with this key has already created. It is looked up before anything else about the call is checked. */
export function findCreated({ method, key }: Creation): Job | null {
  const creation = key && creations.get(key);
  if (!creation) return null;
  if (creation.method !== method) throw refuse(-32602, `the key belongs to a job that ${creation.method} created`);
  return getJob(creation.job);
}

/** A PR has at most one job that has not ended. */
export function requireFreePr(pr: PullRequestUrl | null): void {
  const conflict = pr && jobOnPr(pr);
  if (conflict) throw refusePrConflict(conflict.id);
}

/** Queues a job. The caller has looked for a repeated call. */
export function addJob(draft: JobDraft, { method, key }: Creation, rate: AnnouncementRate): Job {
  requireFreePr(draft.target_pr);
  const job = save({ ...draft, id: jobId(Bun.randomUUIDv7()), status: "queued", created_at: timestamp(new Date().toISOString()) });
  if (key) creations.set(key, { method, job: job.id });
  announceJob(rate);
  return job;
}

const targetOf = (params: JobCreateParams): JobTarget =>
  params.target_pr === undefined
    ? { target_pr: null, target_branch: params.target_branch ?? null, base_ref: params.base_ref }
    : { target_pr: params.target_pr, target_branch: null, base_ref: params.base_ref ?? null };

export function createJob(params: JobCreateParams, rate: AnnouncementRate): JobCreateResult {
  const creation: Creation = { method: "job_create", key: params.key };
  const draft: JobDraft = {
    title: params.title,
    prompt: params.prompt,
    repo: params.repo,
    required_tags: params.required_tags ?? {},
    model: params.model ?? null,
    thinking_effort: params.thinking_effort ?? null,
    priority: params.priority ?? 50,
    weight: params.weight ?? 1,
    idle_timeout: params.idle_timeout ?? 3600,
    reply_id: null,
    ...targetOf(params),
  };
  const { id } = findCreated(creation) ?? addJob(draft, creation, rate);
  return { job_id: id };
}

/** Deletes the job and its key. The caller has checked that nobody has claimed it. */
export function removeJob(id: JobId): void {
  jobs.delete(id);
  unfinished.delete(id);
  for (const [key, { job }] of creations) if (job === id) creations.delete(key);
}

/** A queued job has gone. Workers that it kept waiting may now find another one. */
export function announceRemaining(rate: AnnouncementRate): void {
  if (unfinished.values().some(({ status }) => status === "queued")) announceJob(rate);
}
