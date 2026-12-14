import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { run, safeEnv } from "./exec.ts";
import {
  assertBranchSafeToDelete,
  assertTaskId,
  assertWorktreeClean,
  git,
  gitChecked,
  headReflogOrphans,
  orphanError,
  refSha,
  withRepoLock,
} from "./common.ts";
import { withWorktreeLock } from "./lock.ts";
import type { CreateWorkspaceOptions, ExecOptions, DestroyWorkspaceOptions, Workspace, WorkspaceDriver } from "./types.ts";

export { assertTaskId };

export interface WorktreeDriverOptions {
  /** Directory under which worktrees are created, one per task: `<root>/<taskId>`. */
  root: string;
  /** Test seam: runs right before `git worktree remove`. */
  beforeRemove?: (ws: Workspace) => Promise<void>;
  /** Test seam: runs between the deleteBranch keeper check and the branch deletion. */
  afterBranchCheck?: (ws: Workspace) => Promise<void>;
}

/**
 * v0 workspace driver: one git worktree per task on branch `agent/<taskId>`.
 * The design calls for worktrees off a local bare mirror; the mirror is the
 * caller's concern (pass it as repoPath). This driver works with any local repo.
 */
export function createWorktreeDriver(opts: WorktreeDriverOptions): WorkspaceDriver {
  const root = resolve(opts.root);

  return {
    async create({ taskId, repoPath, baseRef }: CreateWorkspaceOptions): Promise<Workspace> {
      assertTaskId(taskId);
      const repo = resolve(repoPath);
      const path = join(root, taskId);
      const branch = `agent/${taskId}`;
      if (existsSync(path)) throw new Error(`workspace path already exists: ${path}`);

      const baseSha = (await gitChecked(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], repo)).trim();
      await mkdir(root, { recursive: true });
      // -b fails if the branch already exists, which is what we want: never silently reuse old work. Git removes
      // what it half-created itself, and a failed add never touches a pre-existing branch, so nothing to roll back.
      await withWorktreeLock(root, repo, () => gitChecked(["worktree", "add", "-b", branch, path, baseSha], repo));
      return { driver: "worktree", taskId, path, branch, repoPath: repo, baseSha };
    },

    async destroy(ws: Workspace, dopts: DestroyWorkspaceOptions = {}): Promise<void> {
      if (ws.driver !== "worktree") throw new Error(`worktree driver cannot destroy a ${ws.driver} workspace`);
      const branchRef = `refs/heads/${ws.branch}`;
      const present = existsSync(ws.path);

      if (present && !dopts.discardChanges) {
        await assertWorktreeClean(ws.taskId, ws.path);
        // Removing the worktree drops its HEAD and reflog. Commits only reachable from there would be orphaned.
        const reachable =
          (await refSha(ws.repoPath, branchRef)) !== undefined
            ? await git(["merge-base", "--is-ancestor", "HEAD", branchRef], ws.path)
            : undefined;
        if (reachable?.timedOut) throw new Error("git merge-base --is-ancestor timed out");
        if (!reachable || reachable.code === 1) {
          throw new Error(
            `workspace ${ws.taskId}: HEAD is not reachable from ${ws.branch}; removing it would orphan commits. ` +
              `Move them onto the branch or pass discardChanges: true`,
          );
        }
        if (reachable.code !== 0) throw new Error(`git merge-base --is-ancestor failed: ${reachable.stderr.trim()}`);
        const orphans = await headReflogOrphans(ws.path);
        if (orphans.length > 0) throw orphanError(ws.taskId, orphans);
      }
      // Keeper check and branch deletion are one step per repository (another destroy may hold the other keeper).
      const finish = async (): Promise<void> => {
        // Decide before removing anything, so a refusal leaves the workspace and the branch as they were.
        if (dopts.deleteBranch && !dopts.discardChanges) {
          await assertBranchSafeToDelete(ws.repoPath, ws.branch);
          await opts.afterBranchCheck?.(ws);
        }

        if (present) {
          await opts.beforeRemove?.(ws);
          await withWorktreeLock(root, ws.repoPath, () =>
            gitChecked(["worktree", "remove", ...(dopts.discardChanges ? ["--force"] : []), "--", ws.path], ws.repoPath),
          );
        }
        await withWorktreeLock(root, ws.repoPath, () => gitChecked(["worktree", "prune"], ws.repoPath));
        if (dopts.deleteBranch && (await refSha(ws.repoPath, branchRef)) !== undefined) {
          await withWorktreeLock(root, ws.repoPath, () => gitChecked(["branch", "-D", "--", ws.branch], ws.repoPath));
        }
      };
      if (dopts.deleteBranch) await withRepoLock(ws.repoPath, finish);
      else await finish();
    },

    /** Commits already land on the branch (HEAD is attached to it), so there is nothing to publish. */
    async checkpoint(): Promise<void> {},

    exec(ws: Workspace, argv: string[], env?: Record<string, string>, eopts?: ExecOptions) {
      return run(argv, ws.path, safeEnv(env), eopts);
    },
  };
}
