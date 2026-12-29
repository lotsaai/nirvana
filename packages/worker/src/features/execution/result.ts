import { isOversized, pullRequestUrl } from "@nirvana/wire";
import type { CommitId, JobFinishedParams, Publication, Usage, WorkerResultInputValid } from "@nirvana/wire";
import type { ExecutionRecord, FinishedEnd } from "./types.ts";

/** Stands in for a pull request that does not exist yet. None is shorter. */
const SHORTEST_PULL_REQUEST = pullRequestUrl("x");

/** The result of a job whose agent has finished. The message is the final one, which a question does not report. */
export function resultOf(end: FinishedEnd, message: string, usage: Usage, published: Publication): WorkerResultInputValid {
  if (end.kind === "completed") return { reason: "completed", summary: message, usage, ...published };
  return { reason: "input_required", summary: end.text, usage, question: { id: end.id, text: end.text }, ...published };
}

/** The last report of an execution. */
export function settlementOf({ grant, keys }: ExecutionRecord, result: WorkerResultInputValid): JobFinishedParams {
  const { execution_id, lease_id } = grant;
  return { key: keys.finished, execution_id, lease_id, result };
}

/** Throws when the control plane would refuse the result for its size. */
export function requireReportable(record: ExecutionRecord, result: WorkerResultInputValid): void {
  // The frame as it is sent later, with an id that is no shorter.
  const frame = JSON.stringify({
    jsonrpc: "2.0",
    id: Number.MAX_SAFE_INTEGER,
    method: "job_finished",
    params: settlementOf(record, result),
  });
  if (isOversized(frame)) throw new Error("the outcome is too large to be reported");
}

/** Throws when the result of this work would be too large with any pull request, so that it is not published first. */
export function requirePublishable(
  record: ExecutionRecord,
  end: FinishedEnd,
  { commit, message }: { readonly commit: CommitId | null; readonly message: string },
): void {
  const { target_pr } = record.grant.job;
  const published = commit === null ? target_pr !== null && { pr: target_pr } : { commit, pr: target_pr ?? SHORTEST_PULL_REQUEST };
  requireReportable(record, resultOf(end, message, record.job.usage, published || {}));
}
