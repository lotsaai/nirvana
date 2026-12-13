import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { run, runChecked, safeEnv, type RunOptions } from "./exec.ts";
import type { CreateWorkspaceOptions, ExecOptions, DestroyWorkspaceOptions, Workspace, WorkspaceDriver } from "./types.ts";

export interface WorktreeDriverOptions {
  /** Directory under which worktrees are created, one per task: `<root>/<taskId>`. */
  root: string;
  /** Test seam: runs right before `git worktree remove`. */
  beforeRemove?: (ws: Workspace) => Promise<void>;
}

// Task ids become directory names and branch names, so keep them boring.
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function assertTaskId(taskId: string): void {
  if (!TASK_ID.test(taskId) || taskId.includes("..") || taskId.endsWith(".lock")) {
    throw new Error(`invalid task id: ${JSON.stringify(taskId)}`);
  }
}

/** Git lifecycle commands: allowlisted env only (no inherited GIT_DIR/GIT_WORK_TREE/GIT_INDEX_FILE etc.), never prompt. */
const gitEnv = () => safeEnv({ GIT_TERMINAL_PROMPT: "0" });
const git = (argv: string[], cwd: string) => run(["git", ...argv], cwd, gitEnv());
const gitChecked = (argv: string[], cwd: string, opts?: RunOptions) => runChecked(["git", ...argv], cwd, gitEnv(), opts);
/** Destroy's safety listings must see every file; a huge cap (runChecked still throws if even this truncates). */
const LISTING: RunOptions = { maxOutputBytes: 256 * 1024 * 1024, requireCompleteOutput: true };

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
      // -b fails if the branch already exists, which is what we want: never silently reuse old work.
      await gitChecked(["worktree", "add", "-b", branch, path, baseSha], repo);
      return { driver: "worktree", taskId, path, branch, repoPath: repo, baseSha };
    },

    async destroy(ws: Workspace, dopts: DestroyWorkspaceOptions = {}): Promise<void> {
      const branchRef = `refs/heads/${ws.branch}`;
      // show-ref --verify --quiet: exit 0 = exists, 1 = absent, anything else is a real git failure.
      const branchExists = async (): Promise<boolean> => {
        const r = await git(["show-ref", "--verify", "--quiet", branchRef], ws.repoPath);
        if (r.timedOut) throw new Error(`git show-ref ${branchRef} timed out`);
        if (r.code === 0) return true;
        if (r.code === 1) return false;
        throw new Error(`git show-ref ${branchRef} failed (exit ${r.code}): ${r.stderr.trim()}`);
      };

      if (existsSync(ws.path)) {
        if (!dopts.discardChanges) {
          // Status and `worktree remove` both trust the index flags, so edits to files marked assume-unchanged
          // or skip-worktree are invisible to them. Refuse such worktrees rather than lose those edits.
          // -v tags: lowercase = assume-unchanged, S/s = skip-worktree.
          const listed = await gitChecked(["ls-files", "-v", "-z"], ws.path, LISTING);
          const hidden = listed
            .split("\0")
            .filter((e) => e !== "" && (/^[a-z]/.test(e) || e.startsWith("S")))
            .map((e) => e.slice(2));
          if (hidden.length > 0) {
            throw new Error(
              `workspace ${ws.taskId} has tracked files marked assume-unchanged or skip-worktree whose edits git cannot see; ` +
                `clear the flags or pass discardChanges: true\n${hidden.join("\n")}`,
            );
          }
          // --ignored: ignored files are still the agent's files; a "clean" status must not hide them.
          const status = await gitChecked(["status", "--porcelain", "--ignored", "--untracked-files=all"], ws.path, LISTING);
          if (status.trim() !== "") {
            throw new Error(
              `workspace ${ws.taskId} has uncommitted, untracked or ignored files; commit them or pass discardChanges: true\n${status.trim()}`,
            );
          }
          // Removing the worktree drops its HEAD and reflog. Commits only reachable from there would be orphaned.
          const reachable = (await branchExists())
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
        }
        await opts.beforeRemove?.(ws);
        await gitChecked(
          ["worktree", "remove", ...(dopts.discardChanges ? ["--force"] : []), "--", ws.path],
          ws.repoPath,
        );
      }
      await gitChecked(["worktree", "prune"], ws.repoPath);
      if (dopts.deleteBranch && (await branchExists())) {
        await gitChecked(["branch", "-D", "--", ws.branch], ws.repoPath);
      }
    },

    exec(ws: Workspace, argv: string[], env?: Record<string, string>, eopts?: ExecOptions) {
      return run(argv, ws.path, safeEnv(env), eopts);
    },
  };
}
