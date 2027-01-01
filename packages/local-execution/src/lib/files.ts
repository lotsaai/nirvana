import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeSync } from "node:fs";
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

function makeDirectoriesWritable(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  if ((stat.mode & 0o700) !== 0o700) chmodSync(path, stat.mode | 0o700);
  for (const entry of readdirSync(path)) makeDirectoriesWritable(join(path, entry));
}

/** Removes a file or directory tree, restoring owner permissions if a tool left a read-only subdirectory. */
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    if (process.platform === "win32" || !(error instanceof Error) || !("code" in error)) throw error;
    // On macOS, Bun can report a nonempty parent instead of the permission error in its child.
    const nonemptyOnMac = process.platform === "darwin" && error.code === "ENOTEMPTY";
    if (error.code !== "EACCES" && error.code !== "EPERM" && !nonemptyOnMac) throw error;
    makeDirectoriesWritable(path);
    rmSync(path, { recursive: true, force: true });
  }
}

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
