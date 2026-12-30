import { checkResultValid, pullRequestIdentity, RefusalError, refuse } from "@nirvana/wire";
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
import { timestampOf } from "../../lib/time.ts";
import { requireRegistered, type WorkerConnection } from "../connections";
import { getJob, jobOnPr, setJobStatus } from "../jobs";
import { storeQuestion } from "../questions";
import type { ControlRecords, Operation } from "../state";
import { release, workOf } from "./attempts.ts";
import { expireLeases, extended, ownLease } from "./service.ts";
import type { Attempt, Settlement, Started } from "./types.ts";

// The reports of a worker, in the order of checks of docs/design/v0.md, 5.4. The schema of the method is Check 1.

/** Checks 2 to 4. */
function ownAttempt({ lease_id, execution_id }: JobPublishingParams, connection: WorkerConnection, operation: Operation): Attempt {
  const { records } = operation;
  requireRegistered(operation, connection);
  if (ownLease(records, lease_id, connection).id !== execution_id) throw refuse(-32005);
  expireLeases(operation);
  return ownLease(records, lease_id, connection);
}

/** Check 6. A lease that passes is renewed, whatever comes of the report: a refusal keeps what was saved before it. */
function renewActive(attempt: Attempt, operation: Operation): Attempt {
  if (attempt.lease === "expired") throw refuse(-32002);
  if (attempt.lease !== "active") throw refuse(-32001);
  const renewed = extended(attempt, operation);
  operation.records.saveAttempt(renewed);
  return renewed;
}

const acceptsAgent = ({ required_tags }: Job, agent: string): boolean => required_tags.agents?.includes(agent) ?? true;

export function reportStarted(params: JobStartedParams, connection: WorkerConnection, operation: Operation): JobStartedResult {
  const { records } = operation;
  const attempt = renewActive(ownAttempt(params, connection, operation), operation);
  const job = getJob(records, attempt.job);
  const { id, status } = job;
  const answer: JobStartedResult = { status: status === "cancelling" ? "cancelling" : "ok" };
  const { key, agent, agent_session_id: agentSessionId, workspace } = params;
  if (attempt.started) {
    if (attempt.started.key !== key) throw refuse(-32602, "the execution was started with another key");
    return answer;
  }
  if (!acceptsAgent(job, agent)) throw refuse(-32602, "the job does not accept this agent");
  if (status === "publishing") throw refuse(-32004, "the work was done by another execution");
  records.saveAttempt({ ...attempt, started: { key, agent, agentSessionId, workspace } });
  if (status === "leased") setJobStatus(records, id, "running");
  return answer;
}

/**
 * Whether everything but the checkpoint allows this publication, so that it has to be looked up. It changes nothing: a
 * lease that has run out is taken for expired, and is not made so.
 */
export function needsCheckpoint(
  { lease_id, execution_id }: JobPublishingParams,
  connection: WorkerConnection,
  { records, connections, now }: Operation,
): boolean {
  const attempt = records.attemptByLease(lease_id);
  if (connections.subscriptionOf(connection) === null || attempt?.worker !== connection.worker || attempt.id !== execution_id) return false;
  if (attempt.lease !== "active" || now.getTime() >= Date.parse(attempt.expiresAt) || !attempt.started || attempt.published) return false;
  const { status } = getJob(records, attempt.job);
  return status === "running" || status === "cancelling";
}

/** `isStored` is what the lookup has found. That it found nothing is refused at Check 7, and not before. */
export function reportPublishing(
  params: JobPublishingParams,
  isStored: boolean,
  connection: WorkerConnection,
  operation: Operation,
): EmptyObject {
  const { records, now } = operation;
  const attempt = renewActive(ownAttempt(params, connection, operation), operation);
  const { id, status } = getJob(records, attempt.job);
  const { key } = params;
  if (attempt.published) {
    if (attempt.published.key !== key) throw refuse(-32602, "the execution was published with another key");
    return {};
  }
  if (!attempt.started || (status !== "running" && status !== "cancelling")) throw refuse(-32004, "the execution has no work to publish");
  if (!isStored) throw refuse(-32004, "the execution has no checkpoint");
  records.saveAttempt({ ...attempt, published: { key, at: timestampOf(now) } });
  setJobStatus(records, id, "publishing");
  return {};
}

type PublishedResultInput = Exclude<WorkerResultInputValid, EndedResultInput>;

/** Check 7 for a result without a publication. `started` is that of the execution that did the work. */
function settleEnded(input: EndedResultInput, job: Job, started: Started | null): Settlement {
  const { reason, summary, usage, agent } = input;
  if (agent !== undefined) {
    if (started) throw refuse(-32602, "the agent was already reported at job_started");
    if (!acceptsAgent(job, agent)) throw refuse(-32602, "the job does not accept this agent");
  }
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
function settlePublished(
  records: ControlRecords,
  input: PublishedResultInput,
  job: Job,
  work: Attempt["id"],
  started: Started,
): Settlement {
  const { summary, usage, commit = null } = input;
  if (input.pr && job.target_pr && pullRequestIdentity(input.pr) !== pullRequestIdentity(job.target_pr)) {
    throw refuse(-32602, "the PR is not the target PR of the job");
  }
  if (input.pr && jobOnPr(records, input.pr, job.id)) throw refuse(-32602, "another job works on the PR");
  const pr = job.target_pr ?? input.pr ?? null;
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
function settle(records: ControlRecords, input: WorkerResultInputWire, job: Job, work: Attempt): Settlement {
  const isPublished = input.reason === "completed" || input.reason === "input_required";
  if (isPublished && job.status !== "publishing") throw refuse(-32004, "the job is not publishing");
  const checked = checkResultValid(input);
  if (!checked.ok) throw new RefusalError(checked.refusal);
  const { value } = checked;
  if (value.reason !== "completed" && value.reason !== "input_required") return settleEnded(value, job, work.started);
  if (!work.started) throw refuse(-32004, "the execution was not started");
  return settlePublished(records, value, job, work.id, work.started);
}

export function reportFinished(params: JobFinishedParams, connection: WorkerConnection, operation: Operation): EmptyObject {
  const { records } = operation;
  const own = ownAttempt(params, connection, operation);
  const { key } = params;
  if (own.finished) {
    if (own.finished.key !== key) throw refuse(-32602, "the execution was finished with another key");
    return {};
  }
  const attempt = renewActive(own, operation);
  const job = getJob(records, attempt.job);
  const settlement = settle(records, params.result, job, workOf(records, job.id) ?? attempt);

  const { result, pr } = settlement;
  release(records, { ...attempt, finished: { key, ...settlement } }, result.reason === "cancelled" ? "cancelled" : "finished");
  setJobStatus(records, job.id, result.reason);
  if (result.reason === "input_required") {
    const { question, agent, agent_session_id: agentSessionId } = result;
    storeQuestion({ job: job.id, question, agent, agentSessionId, pr }, operation);
  }
  return {};
}
