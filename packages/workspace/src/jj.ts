import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runChecked, safeEnv } from "./exec.ts";
import { gitOperationInProgress } from "./safety.ts";
import { assertExecutionId, commitId, workspaceBranch } from "./validators.ts";
import { git, gitChecked, refSha } from "./git.ts";
import { withRepoLock } from "./repo-lock.ts";
import { jjHubPath } from "./handle.ts";
import { LOCK_STALE_MS, type OnLockWait, withHubLock, withWorktreeLock } from "./lock.ts";
import type { CreateWorkspaceOptions, Workspace, WorkspaceDriver } from "./types.ts";

export interface JjDriverOptions {
  /** Directory under which workspaces are created, one per job execution: `<root>/<executionId>`. Hubs live in `<root>/.hub`. */
  root: string;
  /** Test seam: runs inside the hub-init critical section, only when this call is the one that initializes the hub. */
  beforeHubInit?: (hubPath: string) => Promise<void> | void;
  /** Test seam: a hub lock untouched for this long is reclaimed as abandoned. Default 2 minutes. */
  lockStaleMs?: number;
  onLockWait?: OnLockWait;
}

const lines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * jj-first workspace driver. One jj repo ("hub") per source repo, backed by the bare mirror
 * (`jj git init --git-repo`); one colocated jj workspace per job execution, which is also a real git worktree of the
 * mirror, so agents can use plain git inside it. The branch `nirvana-execution-<executionId>` is a jj bookmark and a git branch.
 * The source repo must be a bare mirror: the driver adds `refs/jj/keep/*` and `refs/heads/nirvana-execution-*` to it.
 */
export function createJjDriver(opts: JjDriverOptions): WorkspaceDriver {
  const root = resolve(opts.root);

  /** jj runs with the worker user's own config and identity, as git does. */
  const jjEnv = () => safeEnv({ GIT_TERMINAL_PROMPT: "0" });
  /**
   * The hub has a working copy of its own that nobody uses. Commands that run there at the same time must not write it:
   * each would find it at an operation that it does not know.
   */
  const hubs = join(root, ".hub");
  const jjArgs = (args: string[], cwd: string) => {
    const options = ["jj", "--no-pager", "--color=never"];
    if (cwd.startsWith(hubs) && args[1] !== "add") options.push("--ignore-working-copy");
    return [...options, ...args];
  };
  const jjChecked = (args: string[], cwd: string) => runChecked(jjArgs(args, cwd), cwd, jjEnv());
  const jjLines = async (revset: string, cwd: string) =>
    lines(await jjChecked(["log", "--no-graph", "-r", revset, "-T", 'commit_id ++ "\\n"'], cwd));

  const hubPathFor = (repo: string) => jjHubPath(root, repo);
  const worktreeLocked = <T>(repo: string, fn: () => Promise<T>) =>
    withWorktreeLock(root, repo, fn, opts.lockStaleMs ?? LOCK_STALE_MS, opts.onLockWait);

  /** Create the hub once per source repo, even with concurrent creators in this or another process. */
  async function ensureHub(repo: string): Promise<string> {
    const hub = hubPathFor(repo);
    if (existsSync(hub)) return hub;
    await withHubLock(
      hub,
      opts.lockStaleMs ?? LOCK_STALE_MS,
      async () => {
        if (existsSync(hub)) return; // another creator published it while we waited
        await opts.beforeHubInit?.(hub);
        // Initialize beside the final path and rename: the hub path never exists half-built. Keep the staging
        // name shorter than the final name because jj's object filenames can reach Windows' path limit.
        const tmp = await mkdtemp(join(hubs, ".tmp-"));
        try {
          await jjChecked(["git", "init", "--git-repo", repo, tmp], root);
          await rename(tmp, hub);
        } catch (e) {
          await rm(tmp, { recursive: true, force: true });
          throw e;
        }
      },
      opts.onLockWait,
    );
    return hub;
  }

  const workspaceNames = async (hub: string) => lines(await jjChecked(["workspace", "list", "-T", 'name ++ "\\n"'], hub));
  const bookmarkRevset = (branch: string) => `bookmarks(exact:${JSON.stringify(branch)})`;
  const commitRevset = (sha: string) => `commit_id(${sha})`;

  /** After a bookmark change, make jj write the git ref, then check the git ref really has the expected value. */
  async function exportAndVerify(cwd: string, repo: string, branch: string, expected: string | undefined): Promise<void> {
    await jjChecked(["git", "export"], cwd);
    const actual = await refSha(repo, `refs/heads/${branch}`);
    if (actual !== expected) {
      throw new Error(
        `exported ref refs/heads/${branch} is ${actual ?? "absent"}, expected ${expected ?? "absent"}; refusing to trust jj's exit code`,
      );
    }
  }

  async function checkpoint(ws: Workspace): Promise<void> {
    if (ws.driver !== "jj") throw new Error(`jj driver cannot checkpoint a ${ws.driver} workspace`);
    if (!existsSync(ws.path)) return;
    await jjChecked(["st"], ws.path); // snapshot the working copy and import raw git commits/HEAD
    // A conflicted bookmark (git moved the branch while an export was blocked) has no single tip to trust. Use jj's own
    // flag: a deletion-versus-commit conflict shows a single target, so counting targets misses it.
    const conflicted = lines(
      await jjChecked(
        ["bookmark", "list", "-T", 'if(remote, "", if(conflict, "C\\n", ""))', `exact:${JSON.stringify(ws.branch)}`],
        ws.path,
      ),
    );
    if (conflicted.length > 0) {
      const targets = await jjLines(bookmarkRevset(ws.branch), ws.path);
      throw new Error(
        `bookmark ${ws.branch} is conflicted (${targets.length} target(s)${targets.length ? `: ${targets.map((t) => t.slice(0, 12)).join(", ")}` : ""}); ` +
          `resolve it with \`jj bookmark set ${ws.branch} -r <commit>\` before checkpoint`,
      );
    }

    // Finalized tip: the newest non-empty commit at or below @-. A non-empty @ is unfinished work, never published.
    // Mid-operation (e.g. an unfinished rebase) HEAD is an intermediate commit; publishing it would outlive an abort.
    const operation = await gitOperationInProgress(ws.path);
    const tips = operation ? [] : await jjLines(`heads(::@- ~ ::${commitRevset(ws.baseSha)} ~ empty())`, ws.path);
    const [tip] = tips;
    if (tips.length === 1 && tip !== undefined) {
      const marks = await jjLines(bookmarkRevset(ws.branch), ws.path);
      if (marks.length <= 1 && marks[0] !== tip) {
        // Never move a diverged bookmark sideways.
        const forward =
          marks.length === 0 || (await jjLines(`${bookmarkRevset(ws.branch)} & ::${commitRevset(tip)}`, ws.path)).length === 1;
        if (forward) {
          await jjChecked(["bookmark", "set", ws.branch, "-r", commitRevset(tip)], ws.path);
          await exportAndVerify(ws.path, ws.repoPath, ws.branch, tip);
        }
      }
    }

    // Whenever the bookmark exists, the git ref must hold it: a retry after a blocked export has nothing left to move
    // but still has to prove the branch is where the work is.
    const held = await jjLines(bookmarkRevset(ws.branch), ws.path);
    if (held.length === 1) await exportAndVerify(ws.path, ws.repoPath, ws.branch, held[0]);

    // Re-attach git HEAD to the branch only when that cannot change anything: HEAD is detached, the branch already
    // points at HEAD's commit, and no git operation is mid-flight.
    const head = (await gitChecked(["rev-parse", "HEAD"], ws.path)).trim();
    const detached = (await git(["symbolic-ref", "-q", "HEAD"], ws.path)).code !== 0;
    if (detached && (await refSha(ws.repoPath, `refs/heads/${ws.branch}`)) === head && !operation) {
      await gitChecked(["switch", ws.branch], ws.path);
    }
  }

  return {
    async create({ executionId, repoPath, baseRef }: CreateWorkspaceOptions): Promise<Workspace> {
      assertExecutionId(executionId);
      const repo = resolve(repoPath);
      const path = join(root, executionId);
      const branch = workspaceBranch(executionId);
      const workspaceName = `exec-${executionId}`; // never "default": the hub owns that name
      if (existsSync(path)) throw new Error(`workspace path already exists: ${path}`);

      if ((await gitChecked(["rev-parse", "--is-bare-repository"], repo)).trim() !== "true") {
        throw new Error(`jj driver needs a bare mirror as repoPath, got a non-bare repository: ${repo}`);
      }
      const baseSha = commitId((await gitChecked(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], repo)).trim());
      // Never reuse old work: an existing branch is somebody's commits.
      if ((await refSha(repo, `refs/heads/${branch}`)) !== undefined) {
        throw new Error(`branch ${branch} already exists in ${repo}; refusing to reuse it`);
      }

      await mkdir(root, { recursive: true });
      const hub = await ensureHub(repo);
      if ((await workspaceNames(hub)).includes(workspaceName)) {
        throw new Error(`jj workspace ${workspaceName} already exists in ${hub}; refusing to reuse it`);
      }
      if ((await jjLines(bookmarkRevset(branch), hub)).length > 0) {
        throw new Error(`bookmark ${branch} already exists in ${hub}; refusing to reuse it`);
      }

      // Roll back only what this attempt created: the path did not exist and the workspace name was free (both
      // checked above); the branch is deleted only if this attempt has created it.
      // Non-recursive mkdir is the claim on the path: EEXIST means another create owns it, and we fail without
      // touching anything of theirs (no rollback runs for a claim we never made).
      await mkdir(path);
      let createdBranch = false;
      let workspaceAdded = false;
      try {
        // The hub sees only what a ref reaches that it has imported. The workspace's own branch makes every commit in the
        // mirror such a one. The zeros are git's way to say that the ref must not exist yet.
        // A fetch deletes a branch that is not upstream, unless a worktree says whose it is: none may come between the two.
        await withRepoLock(
          repo,
          async () => {
            await gitChecked(["update-ref", `refs/heads/${branch}`, baseSha, "0".repeat(baseSha.length)], repo);
            createdBranch = true;
            await worktreeLocked(repo, async () => {
              await jjChecked(["git", "import"], hub);
              await jjChecked(["workspace", "add", "--colocate", "--name", workspaceName, "-r", commitRevset(baseSha), path], hub);
            });
          },
          undefined,
          opts.onLockWait,
        );
        workspaceAdded = true;
        await exportAndVerify(path, repo, branch, baseSha);
        // Attach git HEAD to the branch so a raw `git commit` advances it.
        await gitChecked(["switch", branch], path);
        const attached = (await gitChecked(["symbolic-ref", "-q", "HEAD"], path)).trim();
        if (attached !== `refs/heads/${branch}`) throw new Error(`HEAD is ${attached}, expected refs/heads/${branch}`);
      } catch (e) {
        const problems: string[] = [];
        const attempt = async (what: string, fn: () => Promise<void>) => {
          try {
            await fn();
          } catch (err) {
            problems.push(`${what}: ${(err as Error).message}`);
          }
        };
        // Forget only a workspace this attempt added: the name may belong to a racing create that won.
        if (workspaceAdded)
          await attempt("forget workspace", async () => {
            await jjChecked(["workspace", "forget", workspaceName], hub);
          });
        if (createdBranch) {
          await attempt("delete branch", async () => {
            await jjChecked(["git", "import"], hub);
            await jjChecked(["bookmark", "delete", branch], hub);
            await exportAndVerify(hub, repo, branch, undefined);
          });
        }
        await attempt("remove directory", async () => {
          await rm(path, { recursive: true, force: true });
          await worktreeLocked(repo, () => gitChecked(["worktree", "prune"], repo));
        });
        const err = e instanceof Error ? e : new Error(String(e));
        if (problems.length > 0) err.message += `\n(rollback incomplete: ${problems.join("; ")})`;
        throw err;
      }
      return { driver: "jj", executionId, path, branch, repoPath: repo, baseSha, hubPath: hub, workspaceName };
    },

    checkpoint,

    async destroy(ws: Workspace): Promise<void> {
      if (ws.driver !== "jj") throw new Error(`jj driver cannot destroy a ${ws.driver} workspace`);
      await withRepoLock(
        ws.repoPath,
        async () => {
          // Import first so deleting the bookmark also removes a ref moved by plain git.
          const hub = existsSync(ws.hubPath);
          if (hub) await jjChecked(["git", "import"], ws.hubPath);
          await worktreeLocked(ws.repoPath, async () => {
            if (existsSync(ws.path)) await gitChecked(["worktree", "remove", "--force", "--", ws.path], ws.repoPath);
            await gitChecked(["worktree", "prune"], ws.repoPath);
            if (!hub && (await refSha(ws.repoPath, `refs/heads/${ws.branch}`)) !== undefined) {
              await gitChecked(["branch", "-D", "--", ws.branch], ws.repoPath);
            }
          });
          if (!hub) return;
          if ((await workspaceNames(ws.hubPath)).includes(ws.workspaceName)) {
            await jjChecked(["workspace", "forget", ws.workspaceName], ws.hubPath);
            if ((await workspaceNames(ws.hubPath)).includes(ws.workspaceName)) {
              throw new Error(`jj workspace ${ws.workspaceName} is still registered in ${ws.hubPath} after forget`);
            }
          }
          await jjChecked(["bookmark", "delete", ws.branch], ws.hubPath);
          await exportAndVerify(ws.hubPath, ws.repoPath, ws.branch, undefined);
        },
        "discard",
        opts.onLockWait,
      );
    },
  };
}
