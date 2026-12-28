import { rmSync } from "node:fs";
import { type Checkpoint, downloadCheckpoint, packCheckpoint, readTranscript, uploadCheckpoint, writeTranscript } from "../checkpoints";
import { LeaseLost } from "../leases";
import { checkpointFolder, sessionFolder } from "./persistence.ts";
import type { Execution, FinishedEnd, WorkspaceSource } from "./types.ts";
import { createWorkspace } from "./workspace.ts";

/** Makes everything that the agent needs. It can be repeated until the agent has started. */
export async function prepareExecution(execution: Execution, source: WorkspaceSource): Promise<void> {
  const { settings, lease } = execution;
  await createWorkspace(execution, source);
  const sessions = sessionFolder(execution, "job");
  rmSync(sessions, { recursive: true, force: true });
  if (!lease.grant.resume) return;
  const { transcript } = await downloadCheckpoint(lease, settings.retry, checkpointFolder(execution));
  await writeTranscript(sessions, transcript);
}

/** The checkpoint of finished work, from which another worker can publish it or go on. `bundle` is a file. */
export async function checkpointOf(execution: Execution, end: FinishedEnd, bundle: string): Promise<Checkpoint> {
  const { agent, job, workspace } = execution.record;
  if (!workspace || job.sessionId === null) throw new Error("the execution has no agent session");
  const result = { agent, agent_session_id: job.sessionId, end: { ...end, usage: job.usage } };
  return { transcript: await readTranscript(sessionFolder(execution, "job")), base: workspace.baseSha, result, bundle };
}

/**
 * Keeps the transcript of an execution that failed or was cancelled, when there is one. Nothing goes on from it, so it
 * comes without an outcome, whatever the agent reported. That it cannot be stored changes nothing.
 */
export async function storeTranscript(execution: Execution): Promise<void> {
  const { lease, settings, record } = execution;
  if (!record.workspace) return;
  try {
    const transcript = await readTranscript(sessionFolder(execution, "job"));
    if (transcript.size === 0) return;
    const checkpoint = { transcript, base: record.workspace.baseSha, result: null, bundle: null };
    await uploadCheckpoint(lease, settings.retry, await packCheckpoint(checkpoint, checkpointFolder(execution)));
  } catch (error) {
    if (error instanceof LeaseLost) throw error;
    console.warn("The transcript is not stored:", error instanceof Error ? error.message : error);
  }
}
