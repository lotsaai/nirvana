import type { WorkerResultInputValid, WorkspaceMeta } from "@nirvana/wire";
import { runRef, snapshotRef } from "./refs.ts";
import { settlementOf } from "./result.ts";
import type { AgentRuns, ExecutionRecord, PendingReport, Publication } from "./types.ts";

type EarlierRuns = Omit<AgentRuns, "lastMessage">;

/** The record of a worker from before runs had names. It has no format. */
export interface EarlierRecord extends Pick<ExecutionRecord, "grant" | "leaseTtl" | "agent" | "keys" | "isReported"> {
  readonly format?: never;
  /** What identifies the process of its agent, for whoever has started it. */
  readonly process: object | null;
  readonly job: EarlierRuns;
  readonly publication: Omit<Publication, "publisher"> & { readonly snapshot: string | null; readonly publisher: EarlierRuns | null };
  readonly workspace: WorkspaceMeta | null;
  readonly isWorkspaceReady: boolean;
  readonly result: WorkerResultInputValid | null;
}

/** What a restarted worker would send first. */
function unansweredOf({ grant, keys, agent, job, publication, workspace, isReported, result }: EarlierRecord): PendingReport | null {
  const { execution_id, lease_id } = grant;
  if (result) return null;
  if (publication.isUploaded && !publication.isStored) {
    return { method: "job_publishing", params: { key: keys.publishing, execution_id, lease_id } };
  }
  if (isReported || grant.publishing || !workspace || job.sessionId === null) return null;
  const params = { key: keys.started, execution_id, lease_id, agent, agent_session_id: job.sessionId, workspace };
  return { method: "job_started", params };
}

/**
 * The record as it is now. Changes nothing. A snapshot keeps its name, and what follows from it is found out when the
 * publication goes on: the workspace has the work of the publishing agent in it by now.
 */
function upgradeRecord(earlier: EarlierRecord): ExecutionRecord {
  const { grant, leaseTtl, agent, keys, job, publication, workspace, isWorkspaceReady, isReported, result } = earlier;
  const { snapshot, publisher, ...published } = publication;
  // Also when no process is on record: one can have been started right before the worker ended.
  const run = { ref: runRef(`${grant.execution_id}/${publisher ? "publishing" : "job"}/earlier`), stopReason: null };
  const record: ExecutionRecord = {
    format: 2,
    grant,
    leaseTtl,
    agent,
    keys,
    jobRun: publisher ? null : run,
    publishingRun: publisher ? run : null,
    job: { ...job, lastMessage: null },
    baseline: snapshot === null ? null : { ref: snapshotRef(snapshot), facts: null },
    publication: { ...published, publisher: publisher && { ...publisher, lastMessage: null } },
    workspace: isWorkspaceReady ? workspace : null,
    destination: null,
    isReported,
    unanswered: unansweredOf(earlier),
    settlement: null,
  };
  if (result) record.settlement = settlementOf(record, result);
  return record;
}

export interface RestoredRecords {
  readonly records: readonly ExecutionRecord[];
  /** Those that the version before has written, whose workspaces and processes have yet to be handed over. */
  readonly earlier: readonly EarlierRecord[];
}

/** Reads what a journal holds. It throws when one of them cannot be read, so that nothing is changed before all were. */
export function restoreRecords(entries: readonly { readonly name: string; readonly text: string }[]): RestoredRecords {
  const earlier: EarlierRecord[] = [];
  const records = entries.map(({ name, text }): ExecutionRecord => {
    const record: ExecutionRecord | EarlierRecord = JSON.parse(text);
    if (record.format === 2) return record;
    if (record.format !== undefined || !("process" in record)) {
      throw new Error(`${name} was not written by this version of workspaced or the one before. Nothing was changed.`);
    }
    earlier.push(record);
    return upgradeRecord(record);
  });
  return { records, earlier };
}
