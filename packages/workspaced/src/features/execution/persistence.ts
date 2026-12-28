import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { idempotencyKey } from "@nirvana/wire";
import type { ExecutionId } from "@nirvana/wire";
import type { HeldLease } from "../leases";
import type { AgentRuns, Execution, ExecutionRecord, ExecutionSettings } from "./types.ts";

const RECORD = "record.json";

/** Everything that belongs to one execution is in here. */
export const folderOf = (dataDir: string, id: ExecutionId): string => join(dataDir, "executions", id);

export const sessionFolder = ({ settings, record }: Execution, role: "job" | "publishing"): string =>
  join(folderOf(settings.dataDir, record.grant.execution_id), "sessions", role);

/** Where a checkpoint is packed or unpacked. */
export const checkpointFolder = ({ settings, record }: Execution): string =>
  join(folderOf(settings.dataDir, record.grant.execution_id), "checkpoint");

export const newRuns = (): AgentRuns => ({
  isStarted: false,
  sessionId: null,
  resumes: 0,
  steer: null,
  usage: { input_tokens: 0, output_tokens: 0 },
  end: null,
});

/** Records a new execution, before anything is done for it. */
export function beginExecution(settings: ExecutionSettings, lease: HeldLease, stopping: AbortSignal): Execution {
  const { grant, ttl } = lease;
  const accepted = grant.job.required_tags.agents;
  const agent = settings.agents.find((name) => accepted?.includes(name) ?? true);
  if (agent === undefined) throw new Error("the job accepts none of the agents of this worker");
  const newKey = () => idempotencyKey(crypto.randomUUID());
  const record: ExecutionRecord = {
    grant,
    process: null,
    leaseTtl: ttl,
    agent,
    keys: { started: newKey(), publishing: newKey(), finished: newKey() },
    job: newRuns(),
    publication: {
      snapshot: null,
      publisher: null,
      message: null,
      commit: null,
      isUploaded: false,
      isStored: false,
      isPushed: false,
      stage: null,
      retries: 0,
      failure: null,
    },
    workspace: null,
    isWorkspaceReady: false,
    isReported: false,
    result: null,
  };
  const execution = { settings, lease, record, stopping };
  saveRecord(execution);
  return execution;
}

/** Replaces the record as a whole: a crash leaves the old or the new one. */
export function saveRecord({ settings, record }: Pick<Execution, "settings" | "record">): void {
  const folder = folderOf(settings.dataDir, record.grant.execution_id);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, RECORD);
  // It holds signed URLs, so it is for the user of the worker only.
  const descriptor = openSync(`${file}.new`, "w", 0o600);
  try {
    writeSync(descriptor, JSON.stringify(record));
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(`${file}.new`, file);
}

/** The executions that were in flight when the worker ended, the oldest first. */
export function loadRecords(dataDir: string): ExecutionRecord[] {
  const root = join(dataDir, "executions");
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .toSorted()
    .map((id) => join(root, id, RECORD))
    .filter((file) => existsSync(file))
    .map((file): ExecutionRecord => JSON.parse(readFileSync(file, "utf8")));
}

export function removeFolder({ settings, record }: Execution): void {
  rmSync(folderOf(settings.dataDir, record.grant.execution_id), { recursive: true, force: true });
}
