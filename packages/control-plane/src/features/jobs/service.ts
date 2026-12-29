import { refuse, refusePrConflict } from "@nirvana/wire";
import type {
  CommentId,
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
import { timestampOf } from "../../lib/time.ts";
import { announceJob } from "../connections";
import type { ControlRecords, Operation } from "../state";
import type { Creation, JobDraft, JobRecord } from "./types.ts";

const UNFINISHED: readonly JobStatus[] = ["queued", "leased", "running", "publishing", "cancelling"];

function recordOf(records: ControlRecords, id: JobId): JobRecord {
  const record = records.job(id);
  if (!record) throw refuse(-32006, "no such job");
  return record;
}

export const getJob = (records: ControlRecords, id: JobId): Job => recordOf(records, id).job;

export const listJobs = (params: PageParams<JobId>, { records }: Operation): JobListResult =>
  pageOf(
    records.jobs().map(({ job }) => job),
    ({ id }) => id,
    params,
  );

export function setJobStatus(records: ControlRecords, id: JobId, status: JobStatus): void {
  const record = recordOf(records, id);
  records.saveJob({ ...record, job: { ...record.job, status } });
}

/** Another job that works on this PR and has not ended. */
export const jobOnPr = (records: ControlRecords, pr: PullRequestUrl, except?: JobId): Job | undefined =>
  records.jobsWithStatus(UNFINISHED).find(({ job }) => job.target_pr === pr && job.id !== except)?.job;

/** The job that last resumed from this reply, unless it was deleted. */
export const latestContinuation = (records: ControlRecords, reply: CommentId): Job | undefined =>
  records
    .jobs()
    .map(({ job }) => job)
    .filter(({ reply_id }) => reply_id === reply)
    .toSorted((a, b) => compareIds(a.id, b.id))
    .at(-1);

/** The job that a call with this key has already created. It is looked up before anything else about the call is checked. */
export function findCreated(records: ControlRecords, { method, key }: Creation): Job | null {
  const created = key && records.jobByKey(key);
  if (!created) return null;
  const { creation, job } = created;
  if (creation.method !== method) throw refuse(-32602, `the key belongs to a job that ${creation.method} created`);
  return job;
}

/** A PR has at most one job that has not ended. */
export function requireFreePr(records: ControlRecords, pr: PullRequestUrl | null): void {
  const conflict = pr && jobOnPr(records, pr);
  if (conflict) throw refusePrConflict(conflict.id);
}

/** Queues a job. The caller has looked for a repeated call. */
export function addJob(draft: JobDraft, creation: Creation, operation: Operation): Job {
  const { records, identities, now } = operation;
  requireFreePr(records, draft.target_pr);
  const job: Job = { ...draft, id: identities.newJobId(), status: "queued", created_at: timestampOf(now) };
  records.saveJob({ job, creation });
  announceJob(operation);
  return job;
}

const targetOf = (params: JobCreateParams): JobTarget =>
  params.target_pr === undefined
    ? { target_pr: null, target_branch: params.target_branch ?? null, base_ref: params.base_ref }
    : { target_pr: params.target_pr, target_branch: null, base_ref: params.base_ref ?? null };

export function createJob(params: JobCreateParams, operation: Operation): JobCreateResult {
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
  const { id } = findCreated(operation.records, creation) ?? addJob(draft, creation, operation);
  return { job_id: id };
}

/** A queued job has gone. Workers that it kept waiting may now find another one. */
export function announceRemaining(operation: Operation): void {
  if (operation.records.jobsWithStatus(["queued"]).length > 0) announceJob(operation);
}
