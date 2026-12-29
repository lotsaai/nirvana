import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { untilInterrupted } from "./exec.ts";
import { git } from "./git.ts";
import type { OnLockWait } from "./lock.ts";

/** The repository's canonical git common dir, so symlinked spellings of one mirror share a lock. */
async function canonicalRepoKey(repo: string): Promise<string> {
  const dir = resolve(repo);
  const r = await git(["rev-parse", "--git-common-dir"], dir);
  const common = r.code === 0 ? r.stdout.trim() : "";
  const abs = common === "" ? dir : isAbsolute(common) ? common : resolve(dir, common);
  try {
    return realpathSync(abs);
  } catch {
    return abs; // not a repository: the git commands that follow fail with the real error
  }
}

const repoLocks = new Map<string, Promise<void>>();

/**
 * Serialize calls for the same repository and purpose. Discard must not wait for a stalled fetch.
 * In-process only (the daemon is the single writer per machine); callers serialize across processes themselves.
 */
export async function withRepoLock<T>(repo: string, fn: () => Promise<T>, purpose = "", onWait?: OnLockWait): Promise<T> {
  const key = `${await canonicalRepoKey(repo)}\0${purpose}`;
  // Before it queues, so that nobody waits for a call that this has failed.
  if (repoLocks.has(key)) onWait?.(repo);
  const prev = repoLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  repoLocks.set(key, tail);
  // Not before `prev` has ended, also when this call has given up waiting for it.
  void tail.then(() => {
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  });
  try {
    await untilInterrupted(prev);
    return await fn();
  } finally {
    release();
  }
}
