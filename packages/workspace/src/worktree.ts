import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertExecutionId, commitId, workspaceBranch } from "./validators.ts";
import { gitChecked, refSha } from "./git.ts";
import { withRepoLock } from "./repo-lock.ts";
import { type OnLockWait, withWorktreeLock } from "./lock.ts";
import type { CreateWorkspaceOptions, Workspace, WorkspaceDriver } from "./types.ts";

export { assertExecutionId };

export interface WorktreeDriverOptions {
  /** Directory under which worktrees are created, one per job execution: `<root>/<executionId>`. */
  root: string;
  onLockWait?: OnLockWait;
}

/**
 * v0 workspace driver: one git worktree per job execution on branch `nirvana-execution-<executionId>`.
 * The design calls for worktrees off a local bare mirror; the mirror is the
 * caller's concern (pass it as repoPath). This driver works with any local repo.
 */
export function createWorktreeDriver(opts: WorktreeDriverOptions): WorkspaceDriver {
  const root = resolve(opts.root);

  return {
    async create({ executionId, repoPath, baseRef }: CreateWorkspaceOptions): Promise<Workspace> {
      assertExecutionId(executionId);
      const repo = resolve(repoPath);
      const path = join(root, executionId);
      const branch = workspaceBranch(executionId);
      if (existsSync(path)) throw new Error(`workspace path already exists: ${path}`);

      const baseSha = commitId((await gitChecked(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], repo)).trim());
      await mkdir(root, { recursive: true });
      // -b fails if the branch already exists, which is what we want: never silently reuse old work. Git removes
      // what it half-created itself, and a failed add never touches a pre-existing branch, so nothing to roll back.
      // No fetch may come between the branch and its worktree: it deletes a branch that is not upstream and has none.
      const add = () => gitChecked(["worktree", "add", "-b", branch, path, baseSha], repo);
      await withRepoLock(repo, () => withWorktreeLock(root, repo, add, undefined, opts.onLockWait), undefined, opts.onLockWait);
      return { driver: "worktree", executionId, path, branch, repoPath: repo, baseSha };
    },

    async destroy(ws: Workspace): Promise<void> {
      if (ws.driver !== "worktree") throw new Error(`worktree driver cannot destroy a ${ws.driver} workspace`);
      await withRepoLock(
        ws.repoPath,
        () =>
          withWorktreeLock(
            root,
            ws.repoPath,
            async () => {
              if (existsSync(ws.path)) await gitChecked(["worktree", "remove", "--force", "--", ws.path], ws.repoPath);
              await gitChecked(["worktree", "prune"], ws.repoPath);
              if ((await refSha(ws.repoPath, `refs/heads/${ws.branch}`)) !== undefined) {
                await gitChecked(["branch", "-D", "--", ws.branch], ws.repoPath);
              }
            },
            undefined,
            opts.onLockWait,
          ),
        "discard",
        opts.onLockWait,
      );
    },

    /** Commits already land on the branch (HEAD is attached to it), so there is nothing to publish. */
    async checkpoint(): Promise<void> {},
  };
}
