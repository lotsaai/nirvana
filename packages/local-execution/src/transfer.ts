import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CheckpointTransfer, Content } from "@nirvana/worker";
import { executionFolder, fileContent } from "./lib/files.ts";

/** Fails a request in which no data has moved for `timeout` milliseconds. */
function idleSignal(timeout: number): { readonly signal: AbortSignal; readonly moved: () => void; readonly end: () => void } {
  const idle = new AbortController();
  const expire = () => idle.abort(new Error(`no data for ${timeout} ms`));
  let timer = setTimeout(expire, timeout);
  const end = () => clearTimeout(timer);
  const moved = () => {
    end();
    timer = setTimeout(expire, timeout);
  };
  return { signal: idle.signal, moved, end };
}

/** Writes the content to a file, and returns its size. */
async function spool(content: Content, file: string, signal: AbortSignal): Promise<number> {
  await using target = await open(file, "w", 0o600);
  let size = 0;
  for await (const chunk of content.open()) {
    signal.throwIfAborted();
    size += chunk.length;
    await target.appendFile(chunk);
  }
  return size;
}

/** Transfers over HTTP, to and from signed URLs. */
export function httpTransfer({ dataDir, timeout }: { readonly dataDir: string; readonly timeout: number }): CheckpointTransfer {
  return {
    async upload({ url }, archive, signal) {
      const folder = join(dataDir, "uploads");
      await mkdir(folder, { recursive: true });
      const file = join(folder, randomUUID());
      try {
        // Object storage does not take a chunked upload, so the length is stated.
        const size = await spool(archive, file, signal);
        const idle = idleSignal(timeout);
        const either = AbortSignal.any([idle.signal, signal]);
        const observed = new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            idle.moved();
            controller.enqueue(chunk);
          },
        });
        try {
          const headers = { "Content-Type": "application/zstd", "Content-Length": String(size) };
          const body = Bun.file(file).stream().pipeThrough(observed);
          const response = await fetch(url, { method: "PUT", headers, body, signal: either });
          await response.bytes();
          return response.status;
        } catch (error) {
          // However the transfer has ended after that, this is why.
          either.throwIfAborted();
          throw error;
        } finally {
          idle.end();
        }
      } finally {
        await rm(file, { force: true });
      }
    },

    async download({ url }, execution, signal) {
      const folder = executionFolder(dataDir, execution);
      await mkdir(folder, { recursive: true });
      const file = join(folder, "checkpoint.tar.zst");
      const idle = idleSignal(timeout);
      const either = AbortSignal.any([idle.signal, signal]);
      try {
        const response = await fetch(url, { signal: either });
        if (!response.ok) {
          await response.bytes();
          return response.status;
        }
        await using target = await open(file, "w", 0o600);
        for await (const chunk of response.body ?? []) {
          idle.moved();
          await target.appendFile(chunk);
        }
        return fileContent(file);
      } catch (error) {
        either.throwIfAborted();
        throw error;
      } finally {
        idle.end();
      }
    },
  };
}
