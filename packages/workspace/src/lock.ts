import { mkdir, rm, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { jjHubPath } from "./handle.ts";

/** In-process half of hub-init serialization, keyed by hub path. The lock directory covers other processes. */
const hubMutex = new Map<string, Promise<void>>();
export const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_WAIT_MS = 3 * 60 * 1000;

export async function withHubLock<T>(hub: string, staleMs: number, fn: () => Promise<T>): Promise<T> {
  const prev = hubMutex.get(hub) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const tail = prev.then(() => mine);
  hubMutex.set(hub, tail);
  await prev;
  const lockDir = `${hub}.lock`;
  try {
    await mkdir(join(hub, ".."), { recursive: true });
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        await mkdir(lockDir); // atomic: exactly one process wins
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const age = await stat(lockDir).then(
          (s) => Date.now() - s.mtimeMs,
          () => 0,
        );
        if (age > staleMs) await rm(lockDir, { recursive: true, force: true }); // holder died
        else if (Date.now() > deadline) throw new Error(`timed out waiting for hub lock ${lockDir}`);
        else await Bun.sleep(25);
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
export function withWorktreeLock<T>(root: string, repo: string, fn: () => Promise<T>, staleMs = LOCK_STALE_MS): Promise<T> {
  return withHubLock(`${jjHubPath(root, repo)}.worktrees`, staleMs, fn);
}
