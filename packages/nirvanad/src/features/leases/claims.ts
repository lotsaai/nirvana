import { executionId, leaseId, refuse, timestamp } from "@nirvana/wire";
import type { Job, LeaseAcquireParams, LeaseAcquireResult, LeaseGrant, RequiredTags, WorkerRole, WorkerTags } from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import { signCheckpointUrl } from "../checkpoints";
import { requireRegistered, type WorkerConnection } from "../connections";
import { announceRemaining, setJobStatus, unfinishedJobs } from "../jobs";
import { findReply } from "../questions";
import { addAttempt, findByExecution, release, unreleasedOf, workOf } from "./attempts.ts";
import { expireLeases } from "./service.ts";
import type { Attempt, LeaseSettings } from "./types.ts";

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

const isClaimable = ({ id, status }: Job): boolean =>
  status === "queued" || (status === "publishing" && unreleasedOf(id)?.lease === "expired");

function selectJobs({ tags, capacity, slots, execution_ids }: LeaseAcquireParams): readonly Job[] {
  const { role = "neutral" } = tags;
  const held = new Set(execution_ids);
  const candidates = [...unfinishedJobs()]
    .filter((job) => {
      // A job that was claimed before keeps its last attempt unreleased until it is claimed again.
      const last = unreleasedOf(job.id);
      return isClaimable(job) && job.weight <= capacity && matches(job.required_tags, tags) && !(last && held.has(last.id));
    })
    .toSorted(inOrderOf(role));

  const selected: Job[] = [];
  let free = slots;
  for (const job of candidates) {
    if (job.weight <= free) {
      selected.push(job);
      free -= job.weight;
    } else if (role !== "light") {
      break;
    }
  }
  return selected;
}

interface Claim {
  readonly attempt: Attempt;
  readonly grant: LeaseGrant;
}

/** The attempt and the grant for a job that was selected. Changes nothing. */
function prepareClaim(job: Job, connection: WorkerConnection, { leaseTtl, checkpointUrlTtl }: LeaseSettings): Claim {
  const now = Date.now();
  const createdAt = timestamp(new Date(now).toISOString());
  const terms = { origin: connection.origin, ttl: checkpointUrlTtl };
  const newAttempt = (source: Attempt["source"]): Attempt => ({
    id: executionId(Bun.randomUUIDv7()),
    leaseId: leaseId(Bun.randomUUIDv7()),
    job: job.id,
    worker: connection.worker,
    createdAt,
    source,
    lease: "active",
    expiresAt: now + leaseTtl * 1000,
    lastActivityAt: createdAt,
    started: null,
    published: null,
    finished: null,
  });
  const leaseOf = (attempt: Attempt) => ({
    lease_id: attempt.leaseId,
    execution_id: attempt.id,
    expires_at: timestamp(new Date(attempt.expiresAt).toISOString()),
    checkpoint_upload: signCheckpointUrl("PUT", attempt.id, terms),
  });

  // Also for a continuation: what is left to do is to publish, and not to resume.
  const work = workOf(job.id);
  if (work?.started) {
    const attempt = newAttempt(work.id);
    const publishing = {
      work_execution_id: work.id,
      branch: work.started.workspace.branch,
      checkpoint_download: signCheckpointUrl("GET", work.id, terms),
    };
    return { attempt, grant: { ...leaseOf(attempt), job: { ...job, status: "publishing" }, publishing } };
  }

  if (job.reply_id === null) {
    const attempt = newAttempt(null);
    return { attempt, grant: { ...leaseOf(attempt), job: { ...job, status: "leased", reply_id: null } } };
  }

  const { reply, asked } = findReply(job.reply_id);
  const { question, agentSessionId } = asked;
  const attempt = newAttempt(question.execution_id);
  const resume = {
    execution_id: question.execution_id,
    agent_session_id: agentSessionId,
    question,
    reply: { id: reply.id, text: reply.text },
    checkpoint_download: signCheckpointUrl("GET", question.execution_id, terms),
  };
  return { attempt, grant: { ...leaseOf(attempt), job: { ...job, status: "leased", reply_id: job.reply_id }, resume } };
}

/** Replaces the last attempt of the job, whose lease has expired. */
function applyClaim({ attempt, grant }: Claim): void {
  const previous = unreleasedOf(attempt.job);
  if (previous) release(previous, "reassigned");
  addAttempt(attempt);
  setJobStatus(attempt.job, grant.job.status);
}

export function acquireLeases(params: LeaseAcquireParams, connection: WorkerConnection, settings: LeaseSettings): LeaseAcquireResult {
  if (params.slots > params.capacity) throw refuse(-32602, "slots exceeds capacity");
  requireRegistered(connection);
  if (params.execution_ids.some((id) => findByExecution(id)?.worker !== connection.worker)) throw refuse(-32005);
  expireLeases();
  const selected = selectJobs(params);
  // Every grant is made before the first job is claimed, so a failure claims none.
  const claims = selected.map((job) => prepareClaim(job, connection, settings));
  claims.forEach(applyClaim);
  if (selected.some(({ status }) => status === "queued")) announceRemaining(settings.announcements);
  return { lease_ttl: settings.leaseTtl, notify_interval: settings.announcements.interval, leases: claims.map(({ grant }) => grant) };
}
