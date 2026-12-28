import type { Usage, WorkerResultInputValid } from "@nirvana/wire";
import type { Config } from "./config.ts";
import {
  beginExecution,
  destroyWorkspace,
  type Execution,
  loadRecords,
  prepareExecution,
  removeFolder,
  runAgent,
  saveRecord,
  stopExecution,
  storeTranscript,
} from "./features/execution";
import { Connection, LeaseLost } from "./features/leases";
import { findSource, publishWork, recoverPublication, reportCheckpoint } from "./features/publishing";

/** A reason can be the whole output of a command. */
const MAX_REASON = 10_000;

const NO_USAGE: Usage = { input_tokens: 0, output_tokens: 0 };

/** Does what is left of the job, and returns its result. Rejects with why it failed, or with LeaseLost. */
async function perform(execution: Execution): Promise<WorkerResultInputValid> {
  const { lease, record } = execution;
  const { job, grant, agent, publication } = record;
  if (publication.failure) throw new Error(publication.failure);
  // Without a pause before it, so that a restarted worker sends this report before it claims.
  if (publication.isUploaded && !publication.isStored) await reportCheckpoint(execution);
  if (grant.publishing) return recoverPublication(execution);

  if (!job.isStarted) {
    await lease.confirmed();
    const source = await findSource(execution);
    await lease.confirmed();
    await prepareExecution(execution, source);
  }
  const end = await runAgent(execution, job, { role: "job" });
  if (end === null) {
    if (job.sessionId !== null) await storeTranscript(execution);
    return { reason: "cancelled", summary: "The job was cancelled.", usage: job.usage, agent };
  }
  if (end.kind === "failed") throw new Error(end.reason);
  await lease.confirmed();
  return publishWork(execution, end);
}

/** The result of an execution that could not do its work. */
async function giveUp(execution: Execution, error: Error): Promise<WorkerResultInputValid> {
  const { lease, record } = execution;
  const { grant, job, publication, agent } = record;
  // A worker that is stopping never gets past this, so nothing fails because its commands were stopped.
  await lease.confirmed();
  console.warn(`Execution ${grant.execution_id} failed:`, error.message);
  const provenance = grant.publishing ? {} : { agent };
  if (!job.isStarted && lease.cancelled.aborted) {
    return { reason: "cancelled", summary: "The job was cancelled.", usage: NO_USAGE, ...provenance };
  }
  const reason = error.message.slice(0, MAX_REASON);
  // The checkpoint of work that is being published stays as it is.
  if (!publication.isUploaded) await storeTranscript(execution);
  return { reason: "failed", summary: reason, usage: job.usage, ...provenance };
}

/** Takes one execution to its end, from wherever its record says that it is. */
async function work(execution: Execution): Promise<void> {
  const { lease, record } = execution;
  const { execution_id, lease_id } = record.grant;
  try {
    if (!record.result) {
      const result = await perform(execution).catch((error: Error) => {
        if (lease.lost.aborted) throw new LeaseLost();
        return giveUp(execution, error);
      });
      await stopExecution(execution);
      if (record.workspace) await destroyWorkspace(execution, record.workspace);
      record.result = result;
      saveRecord(execution);
    }
    await lease.report("job_finished", { key: record.keys.finished, execution_id, lease_id, result: record.result });
  } catch (error) {
    if (!(error instanceof LeaseLost)) lease.lose(error instanceof Error ? (error.stack ?? error.message) : String(error));
    await stopExecution(execution);
    if (record.workspace) await destroyWorkspace(execution, record.workspace);
  }
  removeFolder(execution);
  lease.release();
}

/** Runs until the process ends. */
export async function runWorker({ leases, execution: settings }: Config): Promise<void> {
  const stopping = new AbortController();
  const running = new Set<Execution>();
  const start = (execution: Execution): void => {
    running.add(execution);
    work(execution)
      .then(() => running.delete(execution))
      .catch((error: Error) => {
        // Its slots stay taken: what is left of it could not be removed.
        console.error(`Execution ${execution.record.grant.execution_id} is stuck:`, error);
      });
  };
  const connection = new Connection(leases, (lease) => {
    try {
      start(beginExecution(settings, lease, stopping.signal));
    } catch (error) {
      // Without a record nothing is started. The lease expires, and another worker gets the job.
      lease.lose(error instanceof Error ? error.message : String(error));
      lease.release();
    }
  });

  const records = loadRecords(settings.dataDir);
  // Nothing of an earlier daemon may still work when the leases are confirmed.
  await Promise.all(records.map((record) => stopExecution({ settings, record })));
  for (const record of records) {
    start({ settings, record, lease: connection.hold(record.grant, record.leaseTtl), stopping: stopping.signal });
  }

  const stop = async (): Promise<void> => {
    // First, so that nothing takes what the stopped processes still say for an outcome, or starts another one.
    stopping.abort();
    connection.stop();
    await Promise.all([...running].map((execution) => stopExecution(execution)));
    process.exit(0);
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void stop());
  await connection.run();
}
