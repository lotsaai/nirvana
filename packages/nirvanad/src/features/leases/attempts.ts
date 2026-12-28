import type { ExecutionId, JobId, LeaseId, ReleaseReason } from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import type { Attempt } from "./types.ts";

const byLease = new Map<LeaseId, Attempt>();
const byExecution = new Map<ExecutionId, Attempt>();
const byJob = new Map<JobId, Attempt[]>();
/** At most one for each job: the attempt whose lease is active or expired. */
const unreleased = new Map<JobId, Attempt>();

export function addAttempt(attempt: Attempt): void {
  byLease.set(attempt.leaseId, attempt);
  byExecution.set(attempt.id, attempt);
  byJob.set(attempt.job, [...attemptsOf(attempt.job), attempt]);
  unreleased.set(attempt.job, attempt);
}

export const findByLease = (lease: LeaseId): Attempt | undefined => byLease.get(lease);

export const findByExecution = (execution: ExecutionId): Attempt | undefined => byExecution.get(execution);

export const attemptsOf = (job: JobId): readonly Attempt[] => (byJob.get(job) ?? []).toSorted((a, b) => compareIds(a.id, b.id));

/** The attempt that did the work which is being published. A job enters `publishing` once, so there is one at most. */
export const workOf = (job: JobId): Attempt | undefined => byJob.get(job)?.find(({ published }) => published !== null);

export const unreleasedOf = (job: JobId): Attempt | undefined => unreleased.get(job);

export const unreleasedAttempts = (): Iterable<Attempt> => unreleased.values();

export function release(attempt: Attempt, reason: ReleaseReason): void {
  attempt.lease = reason;
  unreleased.delete(attempt.job);
}
