import type { JobFinishedParams, Usage, WorkerResultInputValid } from "@nirvana/wire";
import {
  beginExecution,
  type Effects,
  type Execution,
  type ExecutionSettings,
  JournalFailure,
  prepareExecution,
  runAgent,
  saveRecord,
  settlementOf,
  stopRuns,
  storeTranscript,
} from "./features/execution";
import { Connection, type ControlLink, type HeldLease, LeaseLost, type LeaseSettings, WorkerStopped } from "./features/leases";
import { findSource, publishWork, recoverPublication, reportCheckpoint } from "./features/publishing";
import { backoff } from "./lib/timing.ts";

/** A reason can be the whole output of a command. */
const MAX_REASON = 10_000;

const NO_USAGE: Usage = { input_tokens: 0, output_tokens: 0 };

/** Everything outside of the worker that it uses. */
export interface WorkerEffects extends Effects {
  readonly link: ControlLink;
}

export interface Worker {
  start(): void;
  /** Resolves when nothing that the worker has started is left. What is in flight goes on after the next start. */
  stop(): Promise<void>;
}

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
    await storeTranscript(execution);
    return { reason: "cancelled", summary: "The job was cancelled.", usage: job.usage, ...(!record.isReported && { agent }) };
  }
  if (end.kind === "failed") throw new Error(end.reason);
  await lease.confirmed();
  return publishWork(execution, end);
}

/** The result of an execution that could not do its work. */
async function giveUp(execution: Execution, error: Error): Promise<WorkerResultInputValid> {
  const { lease, record, effects } = execution;
  const { grant, job, publication, agent } = record;
  // A worker that is stopping never gets past this, so nothing fails because its commands were stopped.
  await lease.confirmed();
  effects.log("warning", `Execution ${grant.execution_id} failed: ${error.message}`);
  const provenance = record.isReported || grant.publishing ? {} : { agent };
  if (!job.isStarted && lease.cancelled.aborted) {
    return { reason: "cancelled", summary: "The job was cancelled.", usage: NO_USAGE, ...provenance };
  }
  const reason = error.message.slice(0, MAX_REASON);
  // The checkpoint of work that is being published stays as it is.
  if (!publication.isUploaded) await storeTranscript(execution);
  return { reason: "failed", summary: reason, usage: job.usage, ...provenance };
}

/** Records the final report before the workspace it depends on can be removed. */
async function settle(execution: Execution): Promise<JobFinishedParams> {
  const { lease, record } = execution;
  const result = await perform(execution).catch((error: Error) => {
    if (error instanceof JournalFailure) throw error;
    // Nothing has failed because it was stopped.
    if (execution.stopping.aborted) throw new WorkerStopped();
    if (lease.lost.aborted) throw new LeaseLost();
    return giveUp(execution, error);
  });
  await stopRuns(execution);
  record.settlement = settlementOf(record, result);
  await saveRecord(execution);
  return record.settlement;
}

/** Cleanup can fail locally without invalidating the lease or the saved report. */
async function cleanUp({ lease, settings, stopping, effects, record }: Execution): Promise<void> {
  const id = record.grant.execution_id;
  for (let attempt = 1; ; attempt += 1) {
    await lease.confirmed();
    try {
      await effects.environment.destroy(id);
      return;
    } catch (error) {
      effects.log("warning", `Could not remove workspace ${id}: ${error instanceof Error ? error.message : String(error)}`);
      await backoff(effects.time, settings.retry, attempt, AbortSignal.any([stopping, lease.lost]), lease.ttl * 1000);
    }
  }
}

/** Takes one execution to its end, from wherever its record says that it is. */
async function work(execution: Execution): Promise<void> {
  const { lease, record, effects } = execution;
  const { environment, journal } = effects;
  const { execution_id } = record.grant;
  try {
    const settlement = record.settlement ?? (await settle(execution));
    await lease.report("job_finished", settlement, cleanUp(execution));
  } catch (error) {
    if (execution.stopping.aborted) {
      if (!(error instanceof WorkerStopped)) {
        effects.log("warning", `Execution ${execution_id} was cut short:`, error instanceof Error ? error : new Error(String(error)));
      }
      // All that the record needs to go on after the next start stays.
      await stopRuns(execution);
      return execution.saving;
    }
    if (!(error instanceof LeaseLost)) lease.lose(error instanceof Error ? (error.stack ?? error.message) : String(error));
    if (error instanceof JournalFailure) {
      // What the journal holds can still be recovered, so nothing is removed but what is running.
      for (const run of [record.jobRun, record.publishingRun]) if (run) await environment.stop(run.ref);
      throw error;
    }
    await stopRuns(execution);
    await environment.destroy(execution_id);
  }
  await journal.remove(execution_id);
  lease.release();
}

/** The worker, without what it runs on. Nothing happens before it is started. */
export function createWorker(settings: LeaseSettings & ExecutionSettings, effects: WorkerEffects): Worker {
  const stopping = new AbortController();
  /** What has to end before the worker has stopped. */
  const tasks = new Set<Promise<void>>();
  const own = (task: Promise<void>): void => {
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  };
  const start = (execution: Execution): void =>
    own(
      work(execution).catch((error: Error) => {
        // Its slots stay taken: what is left of it could not be removed, or is still to be recovered.
        effects.log("error", `Execution ${execution.record.grant.execution_id} is stuck:`, error);
      }),
    );
  const accept = async (lease: HeldLease): Promise<void> => {
    try {
      const execution = await beginExecution(settings, effects, lease, stopping.signal);
      if (!stopping.signal.aborted) start(execution);
    } catch (error) {
      if (stopping.signal.aborted) return;
      // Without a record nothing is started. The lease expires, and another worker gets the job.
      lease.lose(error instanceof Error ? error.message : String(error));
      lease.release();
    }
  };
  const connection = new Connection(settings, effects, (lease) => {
    if (!stopping.signal.aborted) own(accept(lease));
  });

  const run = async (): Promise<void> => {
    const records = await effects.journal.entries();
    if (stopping.signal.aborted) return;
    const executions = records.map((record): Execution => {
      const lease = connection.hold(record.grant, record.leaseTtl);
      return { settings, effects, lease, record, stopping: stopping.signal, saving: Promise.resolve() };
    });
    // Nothing of an earlier daemon may still work when the leases are confirmed.
    await Promise.all(executions.map(stopRuns));
    if (stopping.signal.aborted) return;
    for (const execution of executions) start(execution);
    await connection.run();
  };

  let finished: Promise<void> = Promise.resolve();
  return {
    start() {
      // What it rejects with is not handled here: a worker that cannot run has to end.
      finished = run();
    },
    async stop() {
      // First, so that nothing takes what the stopped runs still say for an outcome, or starts another one.
      stopping.abort(new WorkerStopped());
      connection.stop();
      await finished;
      while (tasks.size > 0) await Promise.all(tasks);
    },
  };
}
