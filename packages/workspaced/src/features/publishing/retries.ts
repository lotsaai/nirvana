import { type Execution, saveRecord } from "../execution";
import { TransferRefused } from "../checkpoints";
import { Interrupted, LeaseLost } from "../leases";

export const RETRIES = 3;

/** Someone else has pushed, so no push succeeds before their commits are merged. It is neither a success nor retried. */
export class PushRefused extends Error {
  override readonly name = "PushRefused";
}

/** Records that the publication is given up, before the worker does anything else about it. Returns the error. */
export function givenUp(execution: Execution, error: Error): Error {
  execution.record.publication.failure = error.message;
  saveRecord(execution);
  return error;
}

/**
 * One step of a publication, with three retries in a row. It runs only while the worker is connected and has the lease.
 * What a lost connection or an expired lease has cut short is repeated, and is not a retry. What fails by itself in that
 * time is one: a publishing agent goes on while the worker is disconnected.
 *
 * A restart does not start the count again: it belongs to the stage in the record. The steps before that one, which a
 * restart repeats, leave it as it is when they succeed.
 */
export async function withRetries<T>(execution: Execution, stage: string, step: () => Promise<T>): Promise<T> {
  const { lease, settings, record, stopping } = execution;
  const { publication } = record;
  for (;;) {
    await lease.confirmed();
    try {
      const result = await step();
      if (publication.stage === stage) {
        publication.stage = null;
        publication.retries = 0;
        saveRecord(execution);
      }
      return result;
    } catch (error) {
      if (lease.lost.aborted) throw new LeaseLost();
      const problem = error instanceof Error ? error : new Error(String(error));
      if (problem instanceof PushRefused) throw problem;
      if (problem instanceof TransferRefused) throw givenUp(execution, problem);
      console.warn("A step of the publication failed:", problem.message);
      // A worker that is stopping has stopped the commands too, and gets no further than the start of this loop.
      if (problem instanceof Interrupted || stopping.aborted) continue;
      if (publication.retries === RETRIES) throw givenUp(execution, problem);
      publication.stage ??= stage;
      publication.retries += 1;
      saveRecord(execution);
    }
    await Bun.sleep(settings.retry.delay * 2 ** (publication.retries - 1));
  }
}
