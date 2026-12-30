import { refuse } from "@nirvana/wire";
import type { Job, JobId, LeaseAcquireParams, LeaseAcquireResult, LeaseGrant, RequiredTags, WorkerRole, WorkerTags } from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import { secondsAfter, timestampOf } from "../../lib/time.ts";
import { requireRegistered, type WorkerConnection } from "../connections";
import { announceRemaining, setJobStatus } from "../jobs";
import { findReply } from "../questions";
import type { ControlRecords, Operation } from "../state";
import { release } from "./attempts.ts";
import { expireLeases } from "./service.ts";
import type { Attempt } from "./types.ts";

const accepts = (accepted: readonly string[] | undefined, ...values: readonly (string | undefined)[]): boolean =>
  !accepted || values.some((value) => value !== undefined && accepted.includes(value));

const matches = (required: RequiredTags, { os, arch, agents, type, gpu, role = "neutral" }: WorkerTags): boolean =>
  accepts(required.os, os) &&
  accepts(required.arch, arch) &&
  accepts(required.agents, ...agents) &&
  accepts(required.type, type) &&
  accepts(required.gpu, gpu) &&
  accepts(required.role, role);

/** By priority, then as the role of the worker prefers, then the oldest job first (docs/design/v0.md, 5.7). */
const inOrderOf =
  (role: WorkerRole) =>
  (a: Job, b: Job): number => {
    const heavier = { neutral: 0, heavy: b.weight - a.weight, light: a.weight - b.weight };
    return b.priority - a.priority || heavier[role] || compareIds(a.id, b.id);
  };

interface Candidate {
  readonly job: Job;
  previous?: Attempt;
}

function selectJobs(records: ControlRecords, { tags, capacity, slots, execution_ids }: LeaseAcquireParams): readonly Candidate[] {
  const { role = "neutral" } = tags;
  const candidates = new Map<JobId, Candidate>();
  for (const { job } of records.jobsWithStatus(["queued", "publishing"])) {
    if (job.weight <= capacity && matches(job.required_tags, tags)) candidates.set(job.id, { job });
  }
  if (candidates.size === 0) return [];

  // A job keeps its last attempt unreleased until it is claimed again.
  for (const attempt of records.unreleasedAttempts()) {
    const candidate = candidates.get(attempt.job);
    if (candidate) candidate.previous = attempt;
  }
  const held = new Set(execution_ids);
  const eligible: Candidate[] = [];
  for (const candidate of candidates.values()) {
    const { job, previous } = candidate;
    if ((job.status !== "queued" && previous?.lease !== "expired") || (previous && held.has(previous.id))) continue;
    eligible.push(candidate);
  }

  const order = inOrderOf(role);
  const selected: Candidate[] = [];
  let free = slots;
  for (const candidate of eligible.sort((a, b) => order(a.job, b.job))) {
    if (candidate.job.weight <= free) {
      selected.push(candidate);
      free -= candidate.job.weight;
    } else if (role !== "light") {
      break;
    }
  }
  return selected;
}

interface Claim {
  readonly attempt: Attempt;
  readonly grant: LeaseGrant;
  readonly previous: Attempt | undefined;
}

/** The attempt and the grant for a job that was selected. */
function prepareClaim({ job, previous }: Candidate, { worker, peer }: WorkerConnection, operation: Operation): Claim {
  const { records, identities, checkpoints, now, settings } = operation;
  const createdAt = timestampOf(now);
  const urlExpiresAt = timestampOf(secondsAfter(now, settings.checkpointUrlTtl));
  const newAttempt = (source: Attempt["source"]): Attempt => ({
    id: identities.newExecutionId(),
    leaseId: identities.newLeaseId(),
    job: job.id,
    worker,
    createdAt,
    source,
    lease: "active",
    expiresAt: timestampOf(secondsAfter(now, settings.leaseTtl)),
    lastActivityAt: createdAt,
    started: null,
    published: null,
    finished: null,
  });
  const leaseOf = (attempt: Attempt) => ({
    lease_id: attempt.leaseId,
    execution_id: attempt.id,
    expires_at: attempt.expiresAt,
    checkpoint_upload: checkpoints.grantUpload(attempt.id, urlExpiresAt, peer.origin),
  });

  // A publication retry carries the original work's execution ID.
  let work: Attempt | null | undefined;
  if (job.status === "publishing" && previous) {
    work = previous.published ? previous : previous.source && records.attempt(previous.source);
  }
  if (work?.started) {
    const attempt = newAttempt(work.id);
    const publishing = {
      work_execution_id: work.id,
      branch: work.started.workspace.branch,
      checkpoint_download: checkpoints.grantDownload(work.id, urlExpiresAt, peer.origin),
    };
    return { attempt, previous, grant: { ...leaseOf(attempt), job: { ...job, status: "publishing" }, publishing } };
  }

  if (job.reply_id === null) {
    const attempt = newAttempt(null);
    return { attempt, previous, grant: { ...leaseOf(attempt), job: { ...job, status: "leased", reply_id: null } } };
  }

  const { reply, asked } = findReply(records, job.reply_id);
  const { question, agentSessionId } = asked;
  const attempt = newAttempt(question.execution_id);
  const resume = {
    execution_id: question.execution_id,
    agent_session_id: agentSessionId,
    question,
    reply: { id: reply.id, text: reply.text },
    checkpoint_download: checkpoints.grantDownload(question.execution_id, urlExpiresAt, peer.origin),
  };
  return { attempt, previous, grant: { ...leaseOf(attempt), job: { ...job, status: "leased", reply_id: job.reply_id }, resume } };
}

/** Replaces the last attempt of the job, whose lease has expired. */
function applyClaim(records: ControlRecords, { attempt, grant, previous }: Claim): void {
  if (previous) release(records, previous, "reassigned");
  records.saveAttempt(attempt);
  setJobStatus(records, attempt.job, grant.job.status);
}

export function acquireLeases(params: LeaseAcquireParams, connection: WorkerConnection, operation: Operation): LeaseAcquireResult {
  const { records, settings } = operation;
  if (params.slots > params.capacity) throw refuse(-32602, "slots exceeds capacity");
  requireRegistered(operation, connection);
  if (params.execution_ids.some((id) => records.attempt(id)?.worker !== connection.worker)) throw refuse(-32005);
  expireLeases(operation);
  const selected = selectJobs(records, params);
  // Every grant is made before the first job is claimed, so a refusal claims none.
  const claims = selected.map((candidate) => prepareClaim(candidate, connection, operation));
  for (const claim of claims) applyClaim(records, claim);
  if (selected.some(({ job }) => job.status === "queued")) announceRemaining(operation);
  return { lease_ttl: settings.leaseTtl, notify_interval: settings.announcements.interval, leases: claims.map(({ grant }) => grant) };
}
