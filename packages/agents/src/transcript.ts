import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Transcript } from "./types.ts";

/**
 * Write the files below `dir`, `main` last: it is what a harness resumes from, so a restore that was interrupted is
 * repeated. Once `main` exists the session may have continued, and nothing is written.
 */
export async function restoreTranscript(dir: string, main: string, transcript: Transcript): Promise<void> {
  if (existsSync(join(dir, main))) return;
  if (transcript[main] === undefined) throw new Error(`the transcript has no ${main}`);
  const names = Object.keys(transcript).filter((name) => name !== main);
  for (const name of [...names, main]) {
    // The names come from another worker.
    if (!/^[\w.-]+(\/[\w.-]+)*$/u.test(name) || name.split("/").includes("..")) throw new Error(`invalid transcript file: ${name}`);
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(`${path}.tmp`, transcript[name] ?? "");
    await rename(`${path}.tmp`, path);
  }
}
