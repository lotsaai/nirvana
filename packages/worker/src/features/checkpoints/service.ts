import { backoff, type RetryPolicy, type Time } from "../../lib/timing.ts";
import { type HeldLease, Interrupted, LeaseLost, whileConfirmed } from "../leases";
import type { Content } from "../../lib/content.ts";
import { packCheckpoint, unpackCheckpoint } from "./archive.ts";
import type { Checkpoint, CheckpointTransfer, StoredCheckpoint } from "./types.ts";

const ATTEMPTS = 3;
const RETRIED_STATUSES: readonly number[] = [419, 429, 500, 502, 503, 504];
/** 5 GiB minus 5 MiB, the largest single upload. */
const MAX_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

/** The object storage has refused, and would again. */
export class TransferRefused extends Error {
  override readonly name = "TransferRefused";
}

/** The content, which fails when it turns out to be larger than what can be uploaded. */
const limited = ({ open }: Content): Content => ({
  async *open() {
    let size = 0;
    for await (const chunk of open()) {
      size += chunk.length;
      if (size > MAX_BYTES)
        throw new TransferRefused(`the upload of the checkpoint was refused: the checkpoint has more than ${MAX_BYTES} bytes`);
      yield chunk;
    }
  },
});

export interface TransferTerms {
  /** Cuts a pause short. */
  readonly stopping: AbortSignal;
  readonly lease: HeldLease;
  readonly settings: { readonly retry: RetryPolicy };
  readonly effects: { readonly time: Time; readonly transfer: CheckpointTransfer };
}

/**
 * Three attempts, each of them only while the worker is connected and has the lease. Neither a URL that has expired, which
 * is replaced once, nor an attempt that the worker's own connection or lease has cut short is one of them.
 */
async function transfer<T extends Content | null>(
  { lease, settings, effects, stopping }: TransferTerms,
  what: "upload" | "download",
  once: (signal: AbortSignal) => Promise<T | number>,
): Promise<T> {
  let isRefreshed = false;
  let problem = "";
  for (let attempt = 1; attempt <= ATTEMPTS;) {
    await lease.confirmed();
    try {
      const outcome = await once(whileConfirmed(lease));
      if (typeof outcome !== "number") return outcome;
      if (outcome === 403 && !isRefreshed) {
        isRefreshed = true;
        await lease.renew();
        continue;
      }
      problem = `HTTP ${outcome}`;
      if (!RETRIED_STATUSES.includes(outcome)) throw new TransferRefused(`the ${what} of the checkpoint was refused: ${problem}`);
    } catch (error) {
      if (lease.lost.aborted) throw new LeaseLost();
      if (error instanceof TransferRefused) throw error;
      if (error instanceof Interrupted) continue;
      problem = error instanceof Error ? error.message : String(error);
    }
    if (attempt < ATTEMPTS) await backoff(effects.time, settings.retry, attempt, stopping);
    attempt += 1;
  }
  throw new Error(`the ${what} of the checkpoint failed ${ATTEMPTS} times: ${problem}`);
}

export async function uploadCheckpoint(terms: TransferTerms, checkpoint: Checkpoint): Promise<void> {
  const archive = limited(packCheckpoint(checkpoint));
  // The lease has a new URL after each renewal.
  await transfer(terms, "upload", async (signal) => {
    const status = await terms.effects.transfer.upload(terms.lease.upload, archive, signal);
    return status >= 200 && status < 300 ? null : status;
  });
}

export async function downloadCheckpoint(terms: TransferTerms): Promise<StoredCheckpoint> {
  const { lease, effects } = terms;
  const { execution_id } = lease.grant;
  return unpackCheckpoint(await transfer(terms, "download", (signal) => effects.transfer.download(lease.download, execution_id, signal)));
}
