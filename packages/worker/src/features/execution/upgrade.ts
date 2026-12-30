import { compile, parseAs, refTo, type WorkerResultInputValid, type WorkspaceMeta } from "@nirvana/wire";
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

const recordOf = (properties: object) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});
const nullable = (rule: object) => ({ anyOf: [rule, { type: "null" }] });
const string = { type: "string" };
const boolean = { type: "boolean" };
const count = { type: "integer", minimum: 0 };
const name = refTo("NonEmptyString");
const key = refTo("Uuid");
const optionalString = nullable(string);
const paths = { type: "array", items: string };
const baselineFields = { differsFromBase: boolean, deletedFromBase: paths };
const workspaceFacts = recordOf({
  ...baselineFields,
  uncommittedPaths: paths,
  untrackedPaths: paths,
  conflictedPaths: paths,
  branchTip: nullable(refTo("CommitHash")),
  head: nullable(recordOf({ commit: refTo("CommitHash"), message: string, isDescendantOfBase: boolean })),
});

const shared = {
  grant: refTo("LeaseGrant"),
  leaseTtl: { type: "integer", minimum: 1 },
  agent: name,
  keys: recordOf({ started: key, publishing: key, finished: key }),
  isReported: boolean,
  workspace: nullable(refTo("WorkspaceMeta")),
};
const earlierRuns = {
  isStarted: boolean,
  sessionId: nullable(name),
  resumes: count,
  steer: optionalString,
  usage: refTo("Usage"),
  end: nullable({
    oneOf: [
      recordOf({ kind: { const: "completed" }, summary: string }),
      recordOf({ kind: { const: "question" }, id: name, text: name }),
      recordOf({ kind: { const: "failed" }, reason: string }),
    ],
  }),
};
const runs = recordOf({ ...earlierRuns, lastMessage: optionalString });
const publication = {
  message: optionalString,
  commit: nullable(refTo("CommitHash")),
  isUploaded: boolean,
  isStored: boolean,
  isPushed: boolean,
  stage: optionalString,
  retries: count,
  failure: optionalString,
};
const run = nullable(
  recordOf({ ref: name, stopReason: nullable({ enum: ["outcome", "hung", "ended", "cancelled", "lost", "stopping"] }) }),
);
const executionRecord = compile<ExecutionRecord | EarlierRecord>({
  oneOf: [
    recordOf({
      ...shared,
      format: { const: 2 },
      jobRun: run,
      publishingRun: run,
      job: runs,
      baseline: nullable(
        recordOf({
          ref: name,
          facts: nullable({ anyOf: [recordOf(baselineFields), workspaceFacts] }),
        }),
      ),
      publication: recordOf({ ...publication, publisher: nullable(runs) }),
      destination: nullable(name),
      unanswered: nullable({
        oneOf: [
          recordOf({ method: { const: "job_started" }, params: refTo("JobStartedParams") }),
          recordOf({ method: { const: "job_publishing" }, params: refTo("JobPublishingParams") }),
        ],
      }),
      settlement: nullable(refTo("JobFinishedParams")),
    }),
    recordOf({
      ...shared,
      job: recordOf(earlierRuns),
      publication: recordOf({ ...publication, snapshot: nullable(name), publisher: nullable(recordOf(earlierRuns)) }),
      // The environment validates its process identity before handing it over.
      process: nullable({ type: "object" }),
      isWorkspaceReady: boolean,
      result: nullable(refTo("WorkerResultInputValid")),
    }),
  ],
});

function readRecord(name: string, text: string): ExecutionRecord | EarlierRecord {
  try {
    return parseAs(name, executionRecord, text);
  } catch (cause) {
    throw new Error(`${name} was not written by this version of workspaced or the one before. Nothing was changed.`, { cause });
  }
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
    const record = readRecord(name, text);
    if (record.format === 2) return record;
    earlier.push(record);
    return upgradeRecord(record);
  });
  return { records, earlier };
}
