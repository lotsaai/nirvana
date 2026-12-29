import type { WorkerResultInputValid } from "@nirvana/wire";
import { type Content, contentOf, isEmpty } from "../../lib/content.ts";
import { downloadCheckpoint, uploadCheckpoint } from "../checkpoints";
import { checkpointOf, type Execution, type FinishedEnd, requireReportable, resultOf, saveRecord } from "../execution";
import { whileConfirmed } from "../leases";
import { commitWork, destinationOf, findPushed, importBundle, publicationBranch, pushWork, recordedWork, recordWork } from "./branch.ts";
import { publishPullRequest } from "./pull-request.ts";
import { withRetries } from "./retries.ts";
import type { FinishedWork } from "./types.ts";

const outcomeOf = (end: FinishedEnd): string => (end.kind === "question" ? end.text : end.summary);

/** Uploads the checkpoint once. It is not changed after that, also when the worker ends before it has reported it. */
async function uploadWork(execution: Execution, end: FinishedEnd, { commit }: FinishedWork): Promise<Content | null> {
  const { effects, record } = execution;
  const { publication, workspace, grant } = record;
  if (!workspace) throw new Error("the execution has no workspace");
  const exported = commit && (await effects.environment.exportWork(grant.execution_id, workspace.baseSha, commit));
  const checkpoint = await checkpointOf(execution, end, exported ?? contentOf());
  if (checkpoint.transcript.length === 0) throw new Error("the agent has not saved its session");
  await withRetries(execution, "upload_checkpoint", () => uploadCheckpoint(execution, checkpoint));
  publication.isUploaded = true;
  await saveRecord(execution);
  return exported;
}

/** Reports the checkpoint that was uploaded, after which any worker can complete the publication. */
export async function reportCheckpoint(execution: Execution): Promise<void> {
  const { lease, record } = execution;
  const { publication, grant, keys } = record;
  const { execution_id, lease_id } = grant;
  const params = { key: keys.publishing, execution_id, lease_id };
  // A restarted worker has it in the journal, and sends it without a pause before it claims.
  if (record.unanswered?.method !== "job_publishing") {
    record.unanswered = { method: "job_publishing", params };
    await saveRecord(execution);
  }
  await lease.report("job_publishing", params);
  publication.isStored = true;
  record.unanswered = null;
  await saveRecord(execution);
}

/** Pushes the work, opens or updates the pull request, and returns the result of the job. */
async function complete(
  execution: Execution,
  end: FinishedEnd,
  work: FinishedWork,
  exported: Content | null,
): Promise<WorkerResultInputValid> {
  const { grant, publication, job: agent } = execution.record;
  const { job } = grant;
  const { commit, message } = work.commit === null || publication.isPushed ? work : await pushWork(execution, work, exported);
  const publish = async () =>
    publishPullRequest(execution, {
      branch: publicationBranch(execution),
      base: job.target_pr === null ? await destinationOf(execution) : null,
      title: job.title || (message.split("\n")[0] ?? ""),
      body: message,
      draft: end.kind === "question",
      commit,
    });
  const pr = commit !== null || job.target_pr !== null ? await withRetries(execution, "pull_request", publish) : null;
  const result = resultOf(end, message, agent.usage, pr === null ? {} : { pr, ...(commit !== null && { commit }) });
  requireReportable(execution.record, result);
  return result;
}

/** Publishes the work of the agent that has run here (docs/design/v0.md, 5.10). It goes on from what is recorded. */
export async function publishWork(execution: Execution, end: FinishedEnd): Promise<WorkerResultInputValid> {
  const work = recordedWork(execution) ?? (await commitWork(execution, outcomeOf(end)));
  await recordWork(execution, work);
  const { publication } = execution.record;
  const exported = publication.isUploaded ? null : await uploadWork(execution, end, work);
  if (!publication.isStored) await reportCheckpoint(execution);
  return complete(execution, end, work, exported);
}

/** Takes the outcome and the work of an execution whose worker was lost over into the record, from its checkpoint. */
async function recoverWork(execution: Execution): Promise<void> {
  const { effects, lease, record } = execution;
  const { repo } = record.grant.job;
  const { base, result, work } = await withRetries(execution, "download_checkpoint", () => downloadCheckpoint(execution));
  if (!result || !work) throw new Error("the checkpoint holds no work to publish");
  const { usage, ...rest } = result.end;
  const end: FinishedEnd = rest.kind === "question" ? rest : { kind: "completed", summary: rest.summary };
  Object.assign(record.job, { end, usage });
  await withRetries(execution, "update_mirror", () => effects.repository.fetch(repo, publicationBranch(execution), whileConfirmed(lease)));

  if (await isEmpty(work)) return recordWork(execution, { commit: null, message: outcomeOf(end) });
  const pushed = await findPushed(execution);
  if (pushed) {
    record.publication.isPushed = true;
    return recordWork(execution, pushed);
  }
  const hasBase = await withRetries(execution, "obtain_base", () => effects.repository.obtain(repo, base, whileConfirmed(lease)));
  if (!hasBase) throw new Error(`the base of the work cannot be obtained: ${base}`);
  await recordWork(execution, await importBundle(execution, work));
}

/** Completes the publication of an execution whose worker was lost. After a restart it goes on from what is recorded. */
export async function recoverPublication(execution: Execution): Promise<WorkerResultInputValid> {
  if (!recordedWork(execution)) await recoverWork(execution);
  const work = recordedWork(execution);
  const { end } = execution.record.job;
  if (!work || (end?.kind !== "completed" && end?.kind !== "question")) throw new Error("the publication has no work");
  return complete(execution, end, work, null);
}
