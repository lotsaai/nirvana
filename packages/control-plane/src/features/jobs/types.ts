import type { IdempotencyKey, Job, JobTarget } from "@nirvana/wire";

export type CreationMethod = "job_create" | "question_reply" | "reply_resume";

/** The call that creates a job. Its key belongs to the job for as long as the job exists. */
export interface Creation {
  readonly method: CreationMethod;
  readonly key: IdempotencyKey | undefined;
}

export interface JobRecord {
  readonly job: Job;
  readonly creation: Creation;
}

export type JobDraft = Pick<
  Job,
  "title" | "prompt" | "repo" | "required_tags" | "model" | "thinking_effort" | "priority" | "weight" | "idle_timeout" | "reply_id"
> &
  JobTarget;
