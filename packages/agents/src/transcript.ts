import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentKind, AgentSessionId, TranscriptInput } from "./types.ts";

/** Pi stores one file per session, which can be below a nested workspace directory. */
export async function findPiSession(directory: string, session: AgentSessionId): Promise<string | null> {
  if (!/^[\w-]+$/u.test(session)) throw new Error(`invalid pi session id: ${session}`);
  if (!existsSync(directory)) return null;
  for await (const name of new Bun.Glob(`**/*_${session}.jsonl`).scan({ cwd: directory, dot: true })) return name;
  return null;
}

/** Native paths relative to the harness session directory, with the main file first. */
export async function* nativeFiles({
  agent,
  directory,
  session,
}: {
  readonly agent: AgentKind;
  readonly directory: string;
  readonly session: AgentSessionId;
}): AsyncGenerator<string, void> {
  if (agent === "pi") {
    const name = await findPiSession(directory, session);
    if (name !== null) yield name;
    return;
  }
  if (!/^[\w-]+$/u.test(session)) throw new Error(`invalid claude session id: ${session}`);
  const main = `${session}.jsonl`;
  if (!(await Bun.file(join(directory, main)).exists())) return;
  yield main;
  yield* new Bun.Glob(`${session}/**/*`).scan({ cwd: directory, dot: true });
}

const isSafeTranscriptPath = (name: string): boolean =>
  !name.includes("\\") && !name.includes("\0") && !name.split("/").some((part) => part === "" || part === "." || part === "..");

/**
 * Write the files below `dir`, `main` last: it is what a harness resumes from, so a restore that was interrupted is
 * repeated. Once `main` exists the session may have continued, and nothing is written.
 */
export async function restoreTranscript(dir: string, main: string, transcript: TranscriptInput): Promise<void> {
  if (!isSafeTranscriptPath(main)) throw new Error(`invalid transcript file: ${main}`);
  if (existsSync(join(dir, ...main.split("/")))) return;
  if (!Object.hasOwn(transcript, main)) throw new Error(`the transcript has no ${main}`);
  const names = Object.keys(transcript).filter((name) => name !== main);
  for (const name of [...names, main]) {
    if (!isSafeTranscriptPath(name)) throw new Error(`invalid transcript file: ${name}`);
    const path = join(dir, ...name.split("/"));
    const temp = `${path}.${randomUUID()}.tmp`;
    await mkdir(dirname(path), { recursive: true });
    await Bun.write(temp, transcript[name] ?? "");
    await rename(temp, path);
  }
}
