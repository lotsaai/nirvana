import type { HeldLease } from "../leases";
import type { AgentRuns, Effects, Execution, ExecutionRecord, ExecutionSettings } from "./types.ts";

/** The journal could not be written, so nothing that depends on it may happen. What it holds is still to be recovered. */
export class JournalFailure extends Error {
  override readonly name = "JournalFailure";
}

export const newRuns = (): AgentRuns => ({
  isStarted: false,
  sessionId: null,
  resumes: 0,
  steer: null,
  usage: { input_tokens: 0, output_tokens: 0 },
  lastMessage: null,
  end: null,
});

/** Records a new execution, before anything is done for it. */
export async function beginExecution(
  settings: ExecutionSettings,
  effects: Effects,
  lease: HeldLease,
  stopping: AbortSignal,
): Promise<Execution> {
  const { grant, ttl } = lease;
  const { keys } = effects;
  const accepted = grant.job.required_tags.agents;
  const agent = settings.agents.find((name) => accepted?.includes(name) ?? true);
  if (agent === undefined) throw new Error("the job accepts none of the agents of this worker");
  const record: ExecutionRecord = {
    format: 2,
    grant,
    leaseTtl: ttl,
    agent,
    keys: { started: keys.next(), publishing: keys.next(), finished: keys.next() },
    jobRun: null,
    publishingRun: null,
    job: newRuns(),
    baseline: null,
    publication: {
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
    destination: null,
    isReported: false,
    unanswered: null,
    settlement: null,
  };
  const execution: Execution = { settings, effects, lease, record, stopping, saving: Promise.resolve() };
  await saveRecord(execution);
  return execution;
}

/**
 * Saves the record after the saves that were asked for before, and as it is by then. So no save ever puts back what a
 * later one has replaced.
 */
export async function saveRecord(execution: Execution): Promise<void> {
  const { effects, record } = execution;
  const save = execution.saving.then(() => effects.journal.save(record));
  execution.saving = save.catch(() => {});
  try {
    await save;
  } catch (error) {
    throw new JournalFailure(`the journal was not written: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}
