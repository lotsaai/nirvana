import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, rename, rm, stat, utimes } from "node:fs/promises";
import { join, resolve } from "node:path";
import { run, runChecked, safeEnv, type RunOptions } from "./exec.ts";
import {
  assertBranchSafeToDelete,
  assertTaskId,
  assertWorktreeClean,
  git,
  gitChecked,
  gitOperationInProgress,
  headReflogOrphans,
  LISTING,
  orphanError,
  refSha,
  withRepoLock,
} from "./common.ts";
import { jjHubPath } from "./handle.ts";
import type { CreateWorkspaceOptions, DestroyWorkspaceOptions, ExecOptions, Workspace, WorkspaceDriver } from "./types.ts";

export interface JjDriverOptions {
  /** Directory under which workspaces are created, one per task: `<root>/<taskId>`. Hubs live in `<root>/.hub`. */
  root: string;
  /** Test seam: runs right before `git worktree remove`. */
  beforeRemove?: (ws: Workspace) => Promise<void>;
  /** Test seam: runs between the deleteBranch keeper check and the branch deletion. */
  afterBranchCheck?: (ws: Workspace) => Promise<void>;
  /** Test seam: runs inside the hub-init critical section, only when this call is the one that initializes the hub. */
  beforeHubInit?: (hubPath: string) => Promise<void> | void;
  /** Test seam: a hub lock untouched for this long is reclaimed as abandoned. Default 2 minutes. */
  lockStaleMs?: number;
}

const JJ_USER = "nirvana";
const JJ_EMAIL = "nirvana@localhost";

/** In-process half of hub-init serialization, keyed by hub path. The lock directory covers other processes. */
const hubMutex = new Map<string, Promise<void>>();
const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_WAIT_MS = 3 * 60 * 1000;

async function withHubLock<T>(hub: string, staleMs: number, fn: () => Promise<T>): Promise<T> {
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

const lines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

/**
 * jj-first workspace driver. One jj repo ("hub") per source repo, backed by the bare mirror
 * (`jj git init --git-repo`); one colocated jj workspace per task, which is also a real git worktree of the
 * mirror, so agents can use plain git inside it. The branch `agent/<taskId>` is a jj bookmark and a git branch.
 * The source repo must be a bare mirror: the driver adds `refs/jj/keep/*` and `refs/heads/agent/*` to it.
 */
export function createJjDriver(opts: JjDriverOptions): WorkspaceDriver {
  const root = resolve(opts.root);
  const configPath = join(root, ".jj-config.toml");

  /** jj config comes only from a driver-owned empty file, never the user's; identity is fixed so jj never warns. */
  const jjEnv = () => safeEnv({ JJ_CONFIG: configPath, JJ_USER, JJ_EMAIL, GIT_TERMINAL_PROMPT: "0" });
  const jjArgs = (args: string[]) => ["jj", "--no-pager", "--color=never", ...args];
  const jj = (args: string[], cwd: string) => run(jjArgs(args), cwd, jjEnv());
  const jjChecked = (args: string[], cwd: string, o?: RunOptions) => runChecked(jjArgs(args), cwd, jjEnv(), o);
  /** Parsed jj output feeds safety decisions: never accept truncated output, and no graph decoration. */
  const jjLines = async (revset: string, cwd: string, template = 'commit_id ++ "\\n"') =>
    lines(await jjChecked(["log", "--no-graph", "-r", revset, "-T", template], cwd, LISTING));

  async function ensureConfig(): Promise<void> {
    await mkdir(root, { recursive: true });
    await appendFile(configPath, ""); // creates it empty if absent
  }

  const hubPathFor = (repo: string) => jjHubPath(root, repo);

  /** Create the hub once per source repo, even with concurrent creators in this or another process. */
  async function ensureHub(repo: string): Promise<string> {
    const hub = hubPathFor(repo);
    if (existsSync(hub)) return hub;
    await withHubLock(hub, opts.lockStaleMs ?? LOCK_STALE_MS, async () => {
      if (existsSync(hub)) return; // another creator published it while we waited
      await opts.beforeHubInit?.(hub);
      // Initialize beside the final path and rename: the hub path never exists half-built.
      const tmp = `${hub}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
      try {
        await jjChecked(["git", "init", "--git-repo", repo, tmp], root);
        await rename(tmp, hub);
      } catch (e) {
        await rm(tmp, { recursive: true, force: true });
        throw e;
      }
    });
    return hub;
  }

  const workspaceNames = async (hub: string) => lines(await jjChecked(["workspace", "list", "-T", 'name ++ "\\n"'], hub, LISTING));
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
        LISTING,
      ),
    );
    if (conflicted.length > 0) {
      const targets = await jjLines(bookmarkRevset(ws.branch), ws.path);
      throw new Error(
        `bookmark ${ws.branch} is conflicted (${targets.length} target(s)${targets.length ? `: ${targets.map((t) => t.slice(0, 12)).join(", ")}` : ""}); ` +
          `resolve it with \`jj bookmark set ${ws.branch} -r <commit>\` before checkpoint or destroy`,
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
        // Fast-forward only: a bookmark that is not an ancestor of the tip is left alone (destroy will then refuse).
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
    async create({ taskId, repoPath, baseRef }: CreateWorkspaceOptions): Promise<Workspace> {
      assertTaskId(taskId);
      const repo = resolve(repoPath);
      const path = join(root, taskId);
      const branch = `agent/${taskId}`;
      const workspaceName = `task-${taskId}`; // never "default": the hub owns that name
      if (existsSync(path)) throw new Error(`workspace path already exists: ${path}`);

      if ((await gitChecked(["rev-parse", "--is-bare-repository"], repo)).trim() !== "true") {
        throw new Error(`jj driver needs a bare mirror as repoPath, got a non-bare repository: ${repo}`);
      }
      const baseSha = (await gitChecked(["rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`], repo)).trim();
      // Never reuse old work: an existing branch is somebody's commits.
      if ((await refSha(repo, `refs/heads/${branch}`)) !== undefined) {
        throw new Error(`branch ${branch} already exists in ${repo}; refusing to reuse it`);
      }

      await ensureConfig();
      const hub = await ensureHub(repo);
      // The hub only sees refs it has imported. A base fetched into the mirror with plain git is invisible to
      // revsets (and resolves to nothing) until imported, so import before resolving it.
      await jjChecked(["git", "import"], hub);
      if ((await jjLines(commitRevset(baseSha), hub)).length !== 1) {
        throw new Error(`base commit ${baseSha} is not reachable from any ref of ${repo}, so jj cannot use it`);
      }
      if ((await workspaceNames(hub)).includes(workspaceName)) {
        throw new Error(`jj workspace ${workspaceName} already exists in ${hub}; refusing to reuse it`);
      }

      // Roll back only what this attempt created: the path did not exist and the workspace name was free (both
      // checked above); the bookmark is deleted only if our own `bookmark create` succeeded.
      await mkdir(root, { recursive: true });
      // Non-recursive mkdir is the claim on the path: EEXIST means another create owns it, and we fail without
      // touching anything of theirs (no rollback runs for a claim we never made).
      await mkdir(path);
      let createdBookmark = false;
      let workspaceAdded = false;
      try {
        await jjChecked(["workspace", "add", "--colocate", "--name", workspaceName, "-r", commitRevset(baseSha), path], hub);
        workspaceAdded = true;
        await jjChecked(["bookmark", "create", branch, "-r", commitRevset(baseSha)], path);
        createdBookmark = true;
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
        if (createdBookmark) {
          await attempt("delete bookmark", async () => {
            await jjChecked(["bookmark", "delete", branch], hub);
            await exportAndVerify(hub, repo, branch, undefined);
          });
        }
        await attempt("remove directory", async () => {
          await rm(path, { recursive: true, force: true });
          await gitChecked(["worktree", "prune"], repo);
        });
        const err = e instanceof Error ? e : new Error(String(e));
        if (problems.length > 0) err.message += `\n(rollback incomplete: ${problems.join("; ")})`;
        throw err;
      }
      return { driver: "jj", taskId, path, branch, repoPath: repo, baseSha, hubPath: hub, workspaceName };
    },

    checkpoint,

    async destroy(ws: Workspace, dopts: DestroyWorkspaceOptions = {}): Promise<void> {
      if (ws.driver !== "jj") throw new Error(`jj driver cannot destroy a ${ws.driver} workspace`);
      const present = existsSync(ws.path);
      // The hub only knows refs it has imported; plain git may have moved the branch since. Without this, the
      // bookmark delete below could never export (jj refuses to overwrite a ref it has not seen).
      if (existsSync(ws.hubPath)) await jjChecked(["git", "import"], ws.hubPath);

      if (present && !dopts.discardChanges) {
        // Git-level view first (it also sees large, ignored and flagged files jj skips or cannot see).
        await assertWorktreeClean(ws.taskId, ws.path, [".jj"]);
        await jjChecked(["st"], ws.path); // snapshot; imports raw git commits and HEAD
        // jj sees edits to skip-worktree / assume-unchanged files that git status cannot.
        if ((await jjLines("@", ws.path, 'empty ++ "\\n"'))[0] !== "true") {
          throw new Error(`workspace ${ws.taskId}: the jj working-copy commit has changes; commit or discard them (discardChanges: true)`);
        }
        await checkpoint(ws);
        // Commits below @ that neither the base nor the branch holds.
        const unsaved = await jjLines(`(::@ ~ ::${commitRevset(ws.baseSha)} ~ ::${bookmarkRevset(ws.branch)}) ~ empty()`, ws.path);
        if (unsaved.length > 0) {
          throw new Error(
            `workspace ${ws.taskId}: ${unsaved.length} commit(s) are not reachable from ${ws.branch}; ` +
              `removing the workspace would leave them on no branch. Move them onto the branch or pass discardChanges: true\n${unsaved
                .map((s) => s.slice(0, 12))
                .join("\n")}`,
          );
        }
        // Detached-HEAD commits that jj never imported exist only in this worktree's reflog. jj-known commits are
        // covered above (visible) or stay recoverable in the hub (rewritten); only the unknown ones are at risk.
        const orphans = await headReflogOrphans(ws.path);
        const known = new Set<string>();
        for (let i = 0; i < orphans.length; i += 50) {
          const chunk = orphans.slice(i, i + 50);
          for (const sha of await jjLines(chunk.map(commitRevset).join(" | "), ws.path)) known.add(sha);
        }
        const unknown = orphans.filter((s) => !known.has(s));
        if (unknown.length > 0) throw orphanError(ws.taskId, unknown);
      } else if (present) {
        await jj(["st"], ws.path); // best effort: record the working copy so the commit stays visible in the hub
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
          // Not forced without discardChanges: a file that appears after the checks blocks the removal.
          await gitChecked(["worktree", "remove", ...(dopts.discardChanges ? ["--force"] : []), "--", ws.path], ws.repoPath);
        }
        await gitChecked(["worktree", "prune"], ws.repoPath);
        if (existsSync(ws.hubPath)) {
          // forget exits 0 for an unknown name, so confirm through the list.
          if ((await workspaceNames(ws.hubPath)).includes(ws.workspaceName)) {
            await jjChecked(["workspace", "forget", ws.workspaceName], ws.hubPath);
          }
          if ((await workspaceNames(ws.hubPath)).includes(ws.workspaceName)) {
            throw new Error(`jj workspace ${ws.workspaceName} is still registered in ${ws.hubPath} after forget`);
          }
          if (dopts.deleteBranch) {
            // The hub does not auto-export: delete, export, then check the git ref is really gone.
            await jjChecked(["bookmark", "delete", ws.branch], ws.hubPath); // absent bookmark: warning, exit 0
            await exportAndVerify(ws.hubPath, ws.repoPath, ws.branch, undefined);
          }
        } else if (dopts.deleteBranch && (await refSha(ws.repoPath, `refs/heads/${ws.branch}`)) !== undefined) {
          await gitChecked(["branch", "-D", "--", ws.branch], ws.repoPath);
        }
      };
      if (dopts.deleteBranch) await withRepoLock(ws.repoPath, finish);
      else await finish();
    },

    exec(ws: Workspace, argv: string[], env?: Record<string, string>, eopts?: ExecOptions) {
      return run(argv, ws.path, safeEnv({ JJ_USER, JJ_EMAIL, ...env }), eopts);
    },
  };
}
