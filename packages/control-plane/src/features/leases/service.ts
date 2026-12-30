import { refuse } from "@nirvana/wire";
import type {
  EmptyObject,
  Execution,
  JobCancelParams,
  JobCancelResult,
  JobDeleteParams,
  JobGetParams,
  JobGetResult,
  JobId,
  LeaseId,
  LeaseRenewEntry,
  LeaseRenewParams,
  LeaseRenewResult,
  WorkerId,
} from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import { secondsAfter, timestampOf } from "../../lib/time.ts";
import { notifyCancel, requireRegistered, type WorkerConnection } from "../connections";
import { announceRemaining, getJob, setJobStatus } from "../jobs";
import type { ControlRecords, Operation } from "../state";
import { attemptsOf, release, unreleasedOf } from "./attempts.ts";
import type { Attempt } from "./types.ts";

/**
 * Check 4 (docs/design/v0.md, 5.4). There is no timer: every request that passes the checks before it applies the expiry
 * before it reads or changes a job or a lease.
 */
export function expireLeases({ records, now }: Operation): void {
  for (const attempt of records.unreleasedAttempts()) {
    if (attempt.lease !== "active" || now.getTime() < Date.parse(attempt.expiresAt)) continue;
    const { status } = getJob(records, attempt.job);
    if (status === "cancelling") {
      release(records, attempt, "cancelled");
      setJobStatus(records, attempt.job, "cancelled");
    } else {
      records.saveAttempt({ ...attempt, lease: "expired" });
      // The checkpoint of a publishing job is stored, so its work is not done again.
      if (status !== "publishing") setJobStatus(records, attempt.job, "queued");
    }
  }
}

/** The attempt with a new term. It is not saved. */
export const extended = (attempt: Attempt, { now, settings }: Operation): Attempt => ({
  ...attempt,
  expiresAt: timestampOf(secondsAfter(now, settings.leaseTtl)),
  lastActivityAt: timestampOf(now),
});

/** The attempt of a lease of this worker. Any other is refused. */
export function ownLease(records: ControlRecords, id: LeaseId, { worker }: WorkerConnection): Attempt {
  const attempt = records.attemptByLease(id);
  if (attempt?.worker !== worker) throw refuse(-32005);
  return attempt;
}

/** Extends an active lease. Revives an expired one, and restores its job as it was. */
function renew(attempt: Attempt, { peer }: WorkerConnection, operation: Operation): LeaseRenewEntry {
  const { records, checkpoints, now, settings } = operation;
  const { leaseId, id, job, source, started } = attempt;
  if (attempt.lease !== "active" && attempt.lease !== "expired") return { lease_id: leaseId, status: "stale" };
  const renewed: Attempt = { ...extended(attempt, operation), lease: "active" };
  records.saveAttempt(renewed);
  if (getJob(records, job).status === "queued") setJobStatus(records, job, started ? "running" : "leased");
  const urlExpiresAt = timestampOf(secondsAfter(now, settings.checkpointUrlTtl));
  return {
    lease_id: leaseId,
    status: getJob(records, job).status === "cancelling" ? "cancelling" : "active",
    expires_at: renewed.expiresAt,
    checkpoint_upload: checkpoints.grantUpload(id, urlExpiresAt, peer.origin),
    ...(source && { checkpoint_download: checkpoints.grantDownload(source, urlExpiresAt, peer.origin) }),
  };
}

/** All or nothing: a lease that is not the worker's own refuses the batch before any other is extended. */
export function renewLeases({ lease_ids }: LeaseRenewParams, connection: WorkerConnection, operation: Operation): LeaseRenewResult {
  const { records } = operation;
  requireRegistered(operation, connection);
  for (const id of lease_ids) ownLease(records, id, connection);
  expireLeases(operation);
  return { leases: lease_ids.map((id) => renew(ownLease(records, id, connection), connection, operation)) };
}

/** Active leases grouped by worker for the requested page, with each worker's jobs in ID order. */
export function jobsHeldBy(records: ControlRecords, workers: ReadonlySet<WorkerId>): ReadonlyMap<WorkerId, readonly JobId[]> {
  const jobs = new Map<WorkerId, JobId[]>();
  if (workers.size === 0) return jobs;
  for (const { worker, job, lease } of records.unreleasedAttempts()) {
    if (lease !== "active" || !workers.has(worker)) continue;
    const held = jobs.get(worker);
    if (held) held.push(job);
    else jobs.set(worker, [job]);
  }
  for (const held of jobs.values()) held.sort(compareIds);
  return jobs;
}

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

export const getJobWithExecutions = ({ job_id }: JobGetParams, { records }: Operation): JobGetResult => ({
  job: getJob(records, job_id),
  executions: attemptsOf(records, job_id).map(executionOf),
});

/** Work that is being published, and a job that has ended, are not cancelled: the answer says what the job is. */
export function cancelJob({ job_id }: JobCancelParams, operation: Operation): JobCancelResult {
  const { records } = operation;
  const { status } = getJob(records, job_id);
  const attempt = unreleasedOf(records, job_id);
  if (status === "queued") {
    if (attempt) release(records, attempt, "cancelled");
    setJobStatus(records, job_id, "cancelled");
    announceRemaining(operation);
  } else if (attempt && (status === "leased" || status === "running")) {
    setJobStatus(records, job_id, "cancelling");
    notifyCancel(operation, attempt.worker);
  }
  return { job_id, status: getJob(records, job_id).status };
}

/** Only a queued job that nobody has claimed yet. */
export function deleteJob({ job_id }: JobDeleteParams, operation: Operation): EmptyObject {
  const { records } = operation;
  if (getJob(records, job_id).status !== "queued" || records.attemptsOf(job_id).length > 0) throw refuse(-32011);
  records.deleteJob(job_id);
  announceRemaining(operation);
  return {};
}
