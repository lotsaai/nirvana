import { refuse, timestamp } from "@nirvana/wire";
import type {
  EmptyObject,
  Execution,
  JobCancelParams,
  JobCancelResult,
  JobDeleteParams,
  JobGetParams,
  JobGetResult,
  JobId,
  LeaseRenewEntry,
  LeaseRenewParams,
  LeaseRenewResult,
  WorkerId,
} from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import { signCheckpointUrl } from "../checkpoints";
import { type AnnouncementRate, notifyCancel, requireRegistered, type WorkerConnection } from "../connections";
import { announceRemaining, getJob, removeJob, setJobStatus } from "../jobs";
import { attemptsOf, findByLease, release, unreleasedAttempts, unreleasedOf } from "./attempts.ts";
import type { Attempt, LeaseSettings } from "./types.ts";

/**
 * Check 4 (docs/design/v0.md, 5.4). There is no timer: every request that passes the checks before it applies the expiry
 * before it reads or changes a job or a lease.
 */
export function expireLeases(): void {
  const now = Date.now();
  for (const attempt of unreleasedAttempts()) {
    if (attempt.lease !== "active" || now < attempt.expiresAt) continue;
    const { status } = getJob(attempt.job);
    if (status === "cancelling") {
      release(attempt, "cancelled");
      setJobStatus(attempt.job, "cancelled");
    } else {
      attempt.lease = "expired";
      // The checkpoint of a publishing job is stored, so its work is not done again.
      if (status !== "publishing") setJobStatus(attempt.job, "queued");
    }
  }
}

type Term = Pick<Attempt, "expiresAt" | "lastActivityAt">;

function newTerm(leaseTtl: number): Term {
  const now = Date.now();
  return { expiresAt: now + leaseTtl * 1000, lastActivityAt: timestamp(new Date(now).toISOString()) };
}

export function extend(attempt: Attempt, leaseTtl: number): void {
  Object.assign(attempt, newTerm(leaseTtl));
}

/** The answer for one lease, once it has this term. Changes nothing. */
function renewalOf(
  attempt: Attempt,
  { expiresAt }: Term,
  { origin }: WorkerConnection,
  { checkpointUrlTtl }: LeaseSettings,
): LeaseRenewEntry {
  if (attempt.lease !== "active" && attempt.lease !== "expired") return { lease_id: attempt.leaseId, status: "stale" };
  const terms = { origin, ttl: checkpointUrlTtl };
  return {
    lease_id: attempt.leaseId,
    status: getJob(attempt.job).status === "cancelling" ? "cancelling" : "active",
    expires_at: timestamp(new Date(expiresAt).toISOString()),
    checkpoint_upload: signCheckpointUrl("PUT", attempt.id, terms),
    ...(attempt.source && { checkpoint_download: signCheckpointUrl("GET", attempt.source, terms) }),
  };
}

/** Extends an active lease. Revives an expired one, and restores its job as it was. */
function renew(attempt: Attempt, term: Term): void {
  if (attempt.lease !== "active" && attempt.lease !== "expired") return;
  attempt.lease = "active";
  Object.assign(attempt, term);
  if (getJob(attempt.job).status === "queued") setJobStatus(attempt.job, attempt.started ? "running" : "leased");
}

/** All or nothing: a lease that is not the worker's own refuses the batch before any other is extended. */
export function renewLeases({ lease_ids }: LeaseRenewParams, connection: WorkerConnection, settings: LeaseSettings): LeaseRenewResult {
  requireRegistered(connection);
  const attempts = lease_ids.map((id) => {
    const attempt = findByLease(id);
    if (attempt?.worker !== connection.worker) throw refuse(-32005);
    return attempt;
  });
  expireLeases();
  // The whole answer is made before the first lease changes, so a failure changes none.
  const term = newTerm(settings.leaseTtl);
  const leases = attempts.map((attempt) => renewalOf(attempt, term, connection, settings));
  for (const attempt of attempts) renew(attempt, term);
  return { leases };
}

/** The jobs of which the worker has the active lease. */
export const jobsHeldBy = (worker: WorkerId): readonly JobId[] =>
  [...unreleasedAttempts()]
    .filter((attempt) => attempt.worker === worker && attempt.lease === "active")
    .map(({ job }) => job)
    .toSorted(compareIds);

const executionOf = ({ started, published, finished, ...attempt }: Attempt): Execution => ({
  id: attempt.id,
  job_id: attempt.job,
  worker_id: attempt.worker,
  lease_id: attempt.leaseId,
  agent: started?.agent ?? null,
  agent_session_id: started?.agentSessionId ?? null,
  last_activity_at: attempt.lastActivityAt,
  workspace: started?.workspace ?? null,
  publishing_at: published?.at ?? null,
  branch: finished?.branch ?? null,
  commit: finished?.commit ?? null,
  pr: finished?.pr ?? null,
  result: finished?.result ?? null,
  created_at: attempt.createdAt,
});

export const getJobWithExecutions = ({ job_id }: JobGetParams): JobGetResult => ({
  job: getJob(job_id),
  executions: attemptsOf(job_id).map(executionOf),
});

/** Work that is being published, and a job that has ended, are not cancelled: the answer says what the job is. */
export function cancelJob({ job_id }: JobCancelParams, rate: AnnouncementRate): JobCancelResult {
  const { status } = getJob(job_id);
  const attempt = unreleasedOf(job_id);
  if (status === "queued") {
    if (attempt) release(attempt, "cancelled");
    setJobStatus(job_id, "cancelled");
    announceRemaining(rate);
  } else if (attempt && (status === "leased" || status === "running")) {
    setJobStatus(job_id, "cancelling");
    notifyCancel(attempt.worker);
  }
  return { job_id, status: getJob(job_id).status };
}

/** Only a queued job that nobody has claimed yet. */
export function deleteJob({ job_id }: JobDeleteParams, rate: AnnouncementRate): EmptyObject {
  if (getJob(job_id).status !== "queued" || attemptsOf(job_id).length > 0) throw refuse(-32011);
  removeJob(job_id);
  announceRemaining(rate);
  return {};
}
