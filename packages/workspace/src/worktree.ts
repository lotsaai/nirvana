import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { run, runChecked, safeEnv } from "./exec.ts";
import type { CreateWorkspaceOptions, DestroyWorkspaceOptions, Workspace, WorkspaceDriver } from "./types.ts";

export interface WorktreeDriverOptions {
  /** Directory under which worktrees are created, one per task: `<root>/<taskId>`. */
  root: string;
}

// Task ids become directory names and branch names, so keep them boring.
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertTaskId(taskId: string): void {
  if (!TASK_ID.test(taskId) || taskId.includes("..") || taskId.endsWith(".lock")) {
    throw new Error(`invalid task id: ${JSON.stringify(taskId)}`);
  }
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

      const baseSha = (await runChecked(["git", "rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], repo)).trim();
      await mkdir(root, { recursive: true });
      // -b fails if the branch already exists, which is what we want: never silently reuse old work.
      await runChecked(["git", "worktree", "add", "-b", branch, path, baseSha], repo);
      return { driver: "worktree", taskId, path, branch, repoPath: repo, baseSha };
    },

    async destroy(ws: Workspace, dopts: DestroyWorkspaceOptions = {}): Promise<void> {
      if (existsSync(ws.path)) {
        if (!dopts.discardChanges) {
          const status = await runChecked(["git", "status", "--porcelain", "--untracked-files=all"], ws.path);
          if (status.trim() !== "") {
            throw new Error(
              `workspace ${ws.taskId} has uncommitted changes; commit them or pass discardChanges: true\n${status.trim()}`,
            );
          }
        }
        await runChecked(["git", "worktree", "remove", "--force", ws.path], ws.repoPath);
      }
      await run(["git", "worktree", "prune"], ws.repoPath);
      if (dopts.deleteBranch) {
        const r = await run(["git", "branch", "-D", ws.branch], ws.repoPath);
        if (r.code !== 0 && !r.stderr.includes("not found")) {
          throw new Error(`git branch -D ${ws.branch} failed: ${r.stderr.trim()}`);
        }
      }
    },

    exec(ws: Workspace, argv: string[], env?: Record<string, string>) {
      return run(argv, ws.path, safeEnv(env));
    },
  };
}
