import type { Content } from "../../lib/content.ts";
import { type Checkpoint, downloadCheckpoint, uploadCheckpoint } from "../checkpoints";
import { LeaseLost, WorkerStopped } from "../leases";
import { JournalFailure, saveRecord } from "./persistence.ts";
import type { Execution, FinishedEnd, WorkspaceSource } from "./types.ts";

/** Makes a workspace, in place of any that the execution has. */
export async function prepareWorkspace(execution: Execution, source: WorkspaceSource): Promise<void> {
  const { effects, record } = execution;
  const { execution_id, job } = record.grant;
  record.workspace = await effects.environment.prepare({ execution: execution_id, repo: job.repo, ...source });
  await saveRecord(execution);
}

/** Makes everything that the agent needs. It can be repeated until the agent has started. */
export async function prepareExecution(execution: Execution, source: WorkspaceSource): Promise<void> {
  const { execution_id, resume } = execution.record.grant;
  await prepareWorkspace(execution, source);
  if (!resume) return;
  const checkpoint = await downloadCheckpoint(execution);
  await execution.effects.environment.restoreSession(execution_id, checkpoint.transcript());
}

/** The checkpoint of finished work, from which another worker can publish it or go on. */
export async function checkpointOf({ effects, record }: Execution, end: FinishedEnd, work: Content): Promise<Checkpoint> {
  const { agent, job, workspace, grant } = record;
  if (!workspace || job.sessionId === null) throw new Error("the execution has no agent session");
  const transcript = await effects.environment.transcript(grant.execution_id, job.sessionId);
  const result = { agent, agent_session_id: job.sessionId, end: { ...end, usage: job.usage } };
  return { transcript, base: workspace.baseSha, result, work };
}

/**
 * Keeps the transcript of an execution that failed or was cancelled, when there is one. Nothing goes on from it, so it
 * comes without an outcome, whatever the agent reported. That it cannot be stored changes nothing.
 */
export async function storeTranscript(execution: Execution): Promise<void> {
  const { effects, record } = execution;
  const { workspace, job, grant } = record;
  if (!workspace || !job.isStarted) return;
  try {
    const transcript = await effects.environment.transcript(grant.execution_id, job.sessionId);
    if (transcript.length === 0) return;
    await uploadCheckpoint(execution, { transcript, base: workspace.baseSha, result: null, work: null });
  } catch (error) {
    if (error instanceof LeaseLost || error instanceof JournalFailure || error instanceof WorkerStopped) throw error;
    effects.log("warning", `The transcript is not stored: ${error instanceof Error ? error.message : String(error)}`);
  }
}
