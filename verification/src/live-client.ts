import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findEnded, listenersOn, type ProcessIdentity } from "./process-identity.ts";

/** Where the running stack says how to reach it. */
export const STACK_FILE = join(import.meta.dir, "../../.tmp/verify-stack.json");

export interface Stack {
  readonly run_id: string;
  readonly evidence_dir: string;
  readonly url: string;
  readonly admin_token: string;
  /** The Git remote for `repo` of a job. Its branch is `main`. */
  readonly repo: string;
  readonly forge_url: string;
  readonly nirvanad: ProcessIdentity;
  readonly workers: readonly (ProcessIdentity & { readonly worker_id: string; readonly driver: string })[];
}

/** Who reads the file finds all of it, or none. It has the token, so it is only for this user. */
export function writeStack(stack: Stack, file = STACK_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  const partial = `${file}.${process.pid}`;
  writeFileSync(partial, JSON.stringify(stack), { mode: 0o600 });
  renameSync(partial, file);
}

export function readStack(file = STACK_FILE): Stack {
  if (!existsSync(file)) throw new Error("no stack runs. Start it with: mise daemons start verify-stack");
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Throws unless the very processes of the stack live, and its nirvanad is the one that listens at its URL. */
export async function checkProcesses({ url, nirvanad, workers }: Pick<Stack, "url" | "nirvanad" | "workers">): Promise<void> {
  const ended = findEnded([nirvanad, ...workers]);
  if (ended.length > 0) throw new Error(`these processes of the stack have ended: pid ${ended.map(({ pid }) => pid).join(", ")}`);
  const { port } = new URL(url);
  const listeners = await listenersOn(Number(port));
  if (listeners.length !== 1 || listeners[0] !== nirvanad.pid) {
    const found = listeners.length > 0 ? `pid ${listeners.join(", ")}` : "no process";
    throw new Error(`port ${port} belongs to ${found}, and not to nirvanad with pid ${nirvanad.pid}`);
  }
}
