import { checkResultValid, RefusalError, refuse, timestamp } from "@nirvana/wire";
import type {
  EmptyObject,
  EndedResultInput,
  Job,
  JobFinishedParams,
  JobPublishingParams,
  JobStartedParams,
  JobStartedResult,
  WorkerResultInputValid,
  WorkerResultInputWire,
} from "@nirvana/wire";
import { hasCheckpoint } from "../checkpoints";
import { requireRegistered, type WorkerConnection } from "../connections";
import { getJob, jobOnPr, setJobStatus } from "../jobs";
import { storeQuestion } from "../questions";
import { findByLease, release, workOf } from "./attempts.ts";
import { expireLeases, extend } from "./service.ts";
import type { Attempt, Settlement, Started } from "./types.ts";

// The reports of a worker, in the order of checks of docs/design/v0.md, 5.4. The schema of the method is Check 1.

/** Checks 2 to 4. */
function ownAttempt({ lease_id, execution_id }: JobPublishingParams, connection: WorkerConnection): Attempt {
  requireRegistered(connection);
  const attempt = findByLease(lease_id);
  if (attempt?.worker !== connection.worker || attempt.id !== execution_id) throw refuse(-32005);
  expireLeases();
  return attempt;
}

/** Check 6. A lease that passes is renewed, whatever comes of the report. */
function requireActive(attempt: Attempt, leaseTtl: number): Job {
  if (attempt.lease === "expired") throw refuse(-32002);
  if (attempt.lease !== "active") throw refuse(-32001);
  extend(attempt, leaseTtl);
  return getJob(attempt.job);
}

const acceptsAgent = ({ required_tags }: Job, agent: string): boolean => required_tags.agents?.includes(agent) ?? true;

export function reportStarted(params: JobStartedParams, connection: WorkerConnection, leaseTtl: number): JobStartedResult {
  const attempt = ownAttempt(params, connection);
  const job = requireActive(attempt, leaseTtl);
  const { id, status } = job;
  const answer: JobStartedResult = { status: status === "cancelling" ? "cancelling" : "ok" };
  const { key, agent, agent_session_id: agentSessionId, workspace } = params;
  if (attempt.started) {
    if (attempt.started.key !== key) throw refuse(-32602, "the execution was started with another key");
    return answer;
  }
  if (!acceptsAgent(job, agent)) throw refuse(-32602, "the job does not accept this agent");
  if (status === "publishing") throw refuse(-32004, "the work was done by another execution");
  attempt.started = { key, agent, agentSessionId, workspace };
  if (status === "leased") setJobStatus(id, "running");
  return answer;
}

export function reportPublishing(params: JobPublishingParams, connection: WorkerConnection, leaseTtl: number): EmptyObject {
  const attempt = ownAttempt(params, connection);
  const { id, status } = requireActive(attempt, leaseTtl);
  const { key } = params;
  if (attempt.published) {
    if (attempt.published.key !== key) throw refuse(-32602, "the execution was published with another key");
    return {};
  }
  if (!attempt.started || (status !== "running" && status !== "cancelling")) throw refuse(-32004, "the execution has no work to publish");
  if (!hasCheckpoint(attempt.id)) throw refuse(-32004, "the execution has no checkpoint");
  attempt.published = { key, at: timestamp(new Date().toISOString()) };
  setJobStatus(id, "publishing");
  return {};
}

type PublishedResultInput = Exclude<WorkerResultInputValid, EndedResultInput>;

/** Check 7 for a result without a publication. `started` is that of the execution that did the work. */
function settleEnded(input: EndedResultInput, job: Job, started: Started | null): Settlement {
  const { reason, summary, usage, agent } = input;
  if (!started && agent !== undefined && !acceptsAgent(job, agent)) throw refuse(-32602, "the job does not accept this agent");
  if (reason === "cancelled" && job.status !== "cancelling") throw refuse(-32004, "the job was not cancelled");
  return {
    branch: null,
    commit: null,
    pr: null,
    result: {
      agent: started?.agent ?? agent ?? null,
      job: job.id,
      reason,
      summary,
      usage,
      agent_session_id: started?.agentSessionId ?? null,
    },
  };
}

/** Check 7 for the result of a publication. The settlement is that of the reporting execution, the provenance that of `work`. */
function settlePublished(input: PublishedResultInput, job: Job, work: Attempt["id"], started: Started): Settlement {
  const { summary, usage, commit = null } = input;
  if (input.pr && job.target_pr && input.pr !== job.target_pr) throw refuse(-32602, "the PR is not the target PR of the job");
  if (input.pr && jobOnPr(input.pr, job.id)) throw refuse(-32602, "another job works on the PR");
  const pr = input.pr ?? job.target_pr;
  const { agent, agentSessionId, workspace } = started;
  const envelope = { agent, job: job.id, summary, usage, agent_session_id: agentSessionId, ...(pr && { pr }) };
  const settled = { branch: commit && workspace.branch, commit, pr };
  if (input.reason === "completed") return { ...settled, result: { ...envelope, reason: "completed", ...(commit && { commit }) } };
  const question = {
    ...input.question,
    ...(pr && { branch: workspace.branch }),
    commit: commit ?? workspace.baseSha,
    execution_id: work,
  };
  return { ...settled, result: { ...envelope, reason: "input_required", question } };
}

/** Check 7. A reason that the state of the job rules out is refused before the members that do not fit the reason. */
function settle(input: WorkerResultInputWire, job: Job, work: Attempt): Settlement {
  const isPublished = input.reason === "completed" || input.reason === "input_required";
  if (isPublished && job.status !== "publishing") throw refuse(-32004, "the job is not publishing");
  const checked = checkResultValid(input);
  if (!checked.ok) throw new RefusalError(checked.refusal);
  const { value } = checked;
  if (value.reason !== "completed" && value.reason !== "input_required") return settleEnded(value, job, work.started);
  if (!work.started) throw refuse(-32004, "the execution was not started");
  return settlePublished(value, job, work.id, work.started);
}

export function reportFinished(params: JobFinishedParams, connection: WorkerConnection, leaseTtl: number): EmptyObject {
  const attempt = ownAttempt(params, connection);
  const { key } = params;
  if (attempt.finished) {
    if (attempt.finished.key !== key) throw refuse(-32602, "the execution was finished with another key");
    return {};
  }
  const job = requireActive(attempt, leaseTtl);
  const settlement = settle(params.result, job, workOf(job.id) ?? attempt);

  const { result, pr } = settlement;
  attempt.finished = { key, ...settlement };
  release(attempt, result.reason === "cancelled" ? "cancelled" : "finished");
  setJobStatus(job.id, result.reason);
  if (result.reason === "input_required") {
    const { question, agent, agent_session_id: agentSessionId } = result;
    storeQuestion({ job: job.id, question, agent, agentSessionId, pr });
  }
  return {};
}
