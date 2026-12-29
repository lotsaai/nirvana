import { watch } from "node:fs";
import { mkdir, rm, stat, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { jjHubPath } from "./handle.ts";

/** In-process half of hub-init serialization, keyed by hub path. The lock directory covers other processes. */
const hubMutex = new Map<string, Promise<void>>();
export const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_WAIT_MS = 3 * 60 * 1000;

/**
 * Told once by each call that has to wait for a lock which another one holds, with what is locked. What it throws fails
 * that call, which then leaves the lock to the others.
 */
export type OnLockWait = (lock: string) => void;

export async function withHubLock<T>(hub: string, staleMs: number, fn: () => Promise<T>, onWait?: OnLockWait): Promise<T> {
  const lockDir = `${hub}.lock`;
  let isNoticed = false;
  const notice = () => {
    if (isNoticed) return;
    isNoticed = true;
    onWait?.(lockDir);
  };
  // Before it queues, so that nobody waits for a call that this has failed.
  if (hubMutex.has(hub)) notice();
  const prev = hubMutex.get(hub) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  hubMutex.set(hub, tail);
  await prev;
  try {
    await mkdir(join(hub, ".."), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await mkdir(lockDir); // atomic: exactly one process wins
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        // Subscribe before observing the holder so a release during stat cannot be missed.
        const changed = Promise.withResolvers<null>();
        const watcher = watch(dirname(lockDir), (_, name) => {
          if (name === null || name === basename(lockDir)) changed.resolve(null);
        });
        watcher.on("error", changed.reject);
        try {
          const holder = await stat(lockDir).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return null;
          });
          if (!holder) continue;
          const staleAt = holder.mtimeMs + staleMs;
          const now = Date.now();
          if (now >= staleAt) {
            await rm(lockDir, { recursive: true, force: true });
            continue;
          }
          if (now >= deadline) throw new Error(`timed out waiting for hub lock ${lockDir}`);
          notice();
          const timer = setTimeout(() => changed.resolve(null), Math.ceil(Math.min(deadline, staleAt) - now));
          try {
            await changed.promise;
          } finally {
            clearTimeout(timer);
          }
        } finally {
          watcher.close();
        }
      }
    }
    // Keep the lock fresh while we hold it, so a slow init is never mistaken for a dead holder.
    const refresh = setInterval(() => void utimes(lockDir, new Date(), new Date()).catch(() => {}), Math.max(10, staleMs / 4));
    try {
      return await fn();
    } finally {
      clearInterval(refresh);
      await rm(lockDir, { recursive: true, force: true });
    }
  } finally {
    release();
    if (hubMutex.get(hub) === tail) hubMutex.delete(hub);
  }
}

/**
 * Run `fn` with no other worktree-admin step for this mirror running, in this process or another. Git reads every
 * `worktrees/*` admin dir of the mirror in `worktree add`, `worktree remove` and `branch -D`, and a concurrent add
 * has created its dir before it has written `commondir`: the reader then dies with "failed to read .../commondir".
 * So every step that writes or reads those dirs takes this lock, and only for that one git/jj call. Same lock
 * mechanism (and stale-holder handling) as hub initialization, under a name keyed by the same hub path.
 */
export function withWorktreeLock<T>(
  root: string,
  repo: string,
  fn: () => Promise<T>,
  staleMs = LOCK_STALE_MS,
  onWait?: OnLockWait,
): Promise<T> {
  return withHubLock(`${jjHubPath(root, repo)}.worktrees`, staleMs, fn, onWait);
}
