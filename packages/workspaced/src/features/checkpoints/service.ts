import { statSync } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { RetryPolicy } from "../../lib/timing.ts";
import { type HeldLease, Interrupted, LeaseLost } from "../leases";
import { readArchive, writeArchive } from "./archive.ts";
import type { Checkpoint } from "./types.ts";

const ATTEMPTS = 3;
const RETRIED_STATUSES: readonly number[] = [419, 429, 500, 502, 503, 504];
/** 5 GiB minus 5 MiB, the largest single upload. */
const MAX_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

/** The object storage has refused, and would again. */
export class TransferRefused extends Error {
  override readonly name = "TransferRefused";
}

type Direction = "upload" | "download";

/** Moves the file in one request, which fails when no data has moved for `timeout`, or the worker may not have the lease any more. */
async function exchange(lease: HeldLease, what: Direction, file: string, timeout: number): Promise<number> {
  const idle = new AbortController();
  const expire = () => idle.abort(new Error(`no data for ${timeout} ms`));
  let timer = setTimeout(expire, timeout);
  const moved = () => {
    clearTimeout(timer);
    timer = setTimeout(expire, timeout);
  };
  const upload = (): RequestInit => {
    const observed = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        moved();
        controller.enqueue(chunk);
      },
    });
    // Object storage does not take a chunked upload, so the length is stated.
    const headers = { "Content-Type": "application/zstd", "Content-Length": String(statSync(file).size) };
    return { method: "PUT", headers, body: Bun.file(file).stream().pipeThrough(observed) };
  };
  const signal = AbortSignal.any([idle.signal, lease.lost, lease.disconnected, lease.expired]);
  try {
    const response = await fetch(lease[what], { ...(what === "upload" && upload()), signal });
    if (what === "upload" || !response.ok) {
      await response.bytes();
      return response.status;
    }
    await using target = await open(file, "w");
    for await (const chunk of response.body ?? []) {
      moved();
      await target.appendFile(chunk);
    }
    return response.status;
  } catch (error) {
    // However the transfer has ended after that, this is why.
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Three attempts, each of them only while the worker is connected and has the lease. Neither a URL that has expired, which
 * is replaced once, nor an attempt that the worker's own connection or lease has cut short is one of them.
 */
async function transfer(lease: HeldLease, { timeout, delay }: RetryPolicy, what: Direction, file: string): Promise<void> {
  let isRefreshed = false;
  let problem = "";
  for (let attempt = 1; attempt <= ATTEMPTS;) {
    await lease.confirmed();
    try {
      const status = await exchange(lease, what, file, timeout);
      if (status >= 200 && status < 300) return;
      if (status === 403 && !isRefreshed) {
        isRefreshed = true;
        await lease.renew();
        continue;
      }
      problem = `HTTP ${status}`;
      if (!RETRIED_STATUSES.includes(status)) throw new TransferRefused(`the ${what} of the checkpoint was refused: ${problem}`);
    } catch (error) {
      if (lease.lost.aborted) throw new LeaseLost();
      if (error instanceof TransferRefused) throw error;
      if (error instanceof Interrupted) continue;
      problem = error instanceof Error ? error.message : String(error);
    }
    attempt += 1;
    if (attempt <= ATTEMPTS) await Bun.sleep(delay * 2 ** (attempt - 2));
  }
  throw new Error(`the ${what} of the checkpoint failed ${ATTEMPTS} times: ${problem}`);
}

/** Returns the archive, which is in the folder. */
export async function packCheckpoint(checkpoint: Checkpoint, folder: string): Promise<string> {
  const archive = join(folder, "checkpoint.tar.zst");
  await writeArchive(checkpoint, archive);
  if (statSync(archive).size > MAX_BYTES) throw new TransferRefused(`the checkpoint has more than ${MAX_BYTES} bytes`);
  return archive;
}

export const uploadCheckpoint = (lease: HeldLease, retry: RetryPolicy, archive: string): Promise<void> =>
  transfer(lease, retry, "upload", archive);

/** The files of the checkpoint are in the folder, which holds nothing else. */
export async function downloadCheckpoint(lease: HeldLease, retry: RetryPolicy, folder: string): Promise<Checkpoint> {
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const archive = join(folder, "checkpoint.tar.zst");
  await transfer(lease, retry, "download", archive);
  const checkpoint = await readArchive(archive, join(folder, "files"));
  await rm(archive);
  return checkpoint;
}
