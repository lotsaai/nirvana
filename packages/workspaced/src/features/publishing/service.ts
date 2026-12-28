import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkerResultInputValid } from "@nirvana/wire";
import { downloadCheckpoint, packCheckpoint, uploadCheckpoint } from "../checkpoints";
import {
  checkpointFolder,
  checkpointOf,
  type Execution,
  type FinishedEnd,
  git,
  mirrorOf,
  obtainCommit,
  requireReportable,
  resultOf,
  saveRecord,
  updateMirror,
  whileConfirmed,
} from "../execution";
import { commitWork, destinationOf, findPushed, importBundle, publicationBranch, pushWork, recordedWork, recordWork } from "./branch.ts";
import { publishPullRequest } from "./pull-request.ts";
import { withRetries } from "./retries.ts";
import type { FinishedWork } from "./types.ts";

const outcomeOf = (end: FinishedEnd): string => (end.kind === "question" ? end.text : end.summary);

/** Uploads the checkpoint once. It is not changed after that, also when the worker ends before it has reported it. */
async function uploadWork(execution: Execution, end: FinishedEnd): Promise<void> {
  const { lease, settings, record } = execution;
  const { publication, workspace } = record;
  if (!workspace) throw new Error("the execution has no workspace");
  const folder = checkpointFolder(execution);
  mkdirSync(folder, { recursive: true });
  const bundle = join(folder, "workspace.bundle");
  const range = `${workspace.baseSha}..refs/heads/${workspace.branch}`;
  if (publication.commit === null) writeFileSync(bundle, "");
  else await git(execution, mirrorOf(execution), ["bundle", "create", "--quiet", bundle, range]);
  const checkpoint = await checkpointOf(execution, end, bundle);
  if (checkpoint.transcript.size === 0) throw new Error("the agent has not saved its session");
  const archive = await packCheckpoint(checkpoint, folder);
  await withRetries(execution, "upload_checkpoint", () => uploadCheckpoint(lease, settings.retry, archive));
  publication.isUploaded = true;
  saveRecord(execution);
}

/** Reports the checkpoint that was uploaded, after which any worker can complete the publication. */
export async function reportCheckpoint(execution: Execution): Promise<void> {
  const { lease, record } = execution;
  const { publication, grant, keys } = record;
  const { execution_id, lease_id } = grant;
  await lease.report("job_publishing", { key: keys.publishing, execution_id, lease_id });
  publication.isStored = true;
  saveRecord(execution);
}

/** Pushes the work, opens or updates the pull request, and returns the result of the job. */
async function complete(execution: Execution, end: FinishedEnd, work: FinishedWork): Promise<WorkerResultInputValid> {
  const { grant, publication, job: agent } = execution.record;
  const { job } = grant;
  const { commit, message } = work.commit === null || publication.isPushed ? work : await pushWork(execution, work);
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
  recordWork(execution, work);
  const { publication } = execution.record;
  if (!publication.isUploaded) await uploadWork(execution, end);
  if (!publication.isStored) await reportCheckpoint(execution);
  return complete(execution, end, work);
}

/** Takes the outcome and the work of an execution whose worker was lost over into the record, from its checkpoint. */
async function recoverWork(execution: Execution): Promise<void> {
  const { lease, settings, record } = execution;
  const { base, result, bundle } = await withRetries(execution, "download_checkpoint", () =>
    downloadCheckpoint(lease, settings.retry, checkpointFolder(execution)),
  );
  if (!result || bundle === null) throw new Error("the checkpoint holds no work to publish");
  const { usage, ...rest } = result.end;
  const end: FinishedEnd = rest.kind === "question" ? rest : { kind: "completed", summary: rest.summary };
  Object.assign(record.job, { end, usage });
  await withRetries(execution, "update_mirror", () => updateMirror(execution, whileConfirmed(execution)));

  if (Bun.file(bundle).size === 0) return recordWork(execution, { commit: null, message: outcomeOf(end) });
  const pushed = await findPushed(execution);
  if (pushed) {
    record.publication.isPushed = true;
    return recordWork(execution, pushed);
  }
  const hasBase = await withRetries(execution, "obtain_base", () => obtainCommit(execution, base, whileConfirmed(execution)));
  if (!hasBase) throw new Error(`the base of the work cannot be obtained: ${base}`);
  recordWork(execution, await importBundle(execution, bundle));
}

/** Completes the publication of an execution whose worker was lost. After a restart it goes on from what is recorded. */
export async function recoverPublication(execution: Execution): Promise<WorkerResultInputValid> {
  if (!recordedWork(execution)) await recoverWork(execution);
  const work = recordedWork(execution);
  const { end } = execution.record.job;
  if (!work || (end?.kind !== "completed" && end?.kind !== "question")) throw new Error("the publication has no work");
  return complete(execution, end, work);
}
