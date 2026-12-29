import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExecutionId } from "@nirvana/wire";
import type { Content } from "@nirvana/worker";

/** Everything on disk that belongs to one execution is in here. */
export const executionFolder = (dataDir: string, id: ExecutionId): string => join(dataDir, "executions", id);

export const fileContent = (path: string): Content => ({
  async *open() {
    for await (const chunk of Bun.file(path).stream()) yield chunk;
  },
});

/** Replaces the file as a whole: a crash leaves the old or the new one. It is for the user of the worker only. */
export function replaceFile(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const descriptor = openSync(`${file}.new`, "w", 0o600);
  try {
    writeSync(descriptor, text);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameSync(`${file}.new`, file);
}
