import { rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  assertTaskId,
  createWorkspaceDriver,
  jjUnsupportedReason,
  probeTools,
  reconstructWorkspace,
  type Workspace,
  type WorkspaceDriver,
} from "@nirvana/workspace";
import { gitChecked, LISTING } from "./git.ts";
import { ensureMirror, fetchMirror, resolveBase, type ResolvedBase } from "./mirror.ts";
import { liveGroupMembers } from "./quiesce.ts";

/** Ignored build output that `cleanupWorkspace` may delete before the strict destroy. Anything else ignored blocks it. */
export const DEFAULT_CLEAN_NAMES = ["node_modules", "dist", ".next", "target", ".turbo", ".cache"];

/** The session states from which a workspace may be cleaned up. */
export const CLEANABLE_STATES = ["closed", "interrupted"] as const;

export interface WorkspaceManagerOptions {
  /** Bare mirrors live here. */
  checkoutsDir: string;
  /** Workspaces (and jj hubs) live here, one per task id. */
  worktreesDir: string;
  /** Default "auto": jj when the tools allow it, else git worktree (see `createWorkspaceDriver`). */
  prefer?: "auto" | "jj" | "worktree";
  /** Plain directory names (no slashes or glob characters) of ignored output `cleanup` may delete, at any depth. */
  cleanNames?: string[];
  /** Test seam. */
  driver?: WorkspaceDriver;
}

export interface CreateInput {
  taskId: string;
  /** The source repository (path or URL) the mirror is made from. */
  repo: string;
  baseRef: string;
  /**
   * The previous attempt for this task died before its handle was saved: remove what it left behind first. Only valid
   * while no agent has run in the workspace (session state `preparing`), because it discards whatever it finds.
   */
  recover?: boolean;
}

export interface CleanupInput {
  /** The session's state; only `closed` and `interrupted` may be cleaned up. */
  state: string;
  workspace: Workspace;
  /** The session's process group, or null when it never had one. Never signalled: cleanup refuses while it has live members. */
  pgid: number | null;
}

export interface WorkspaceManager {
  readonly driver: WorkspaceDriver;
  /** Mirror `repo`, fetch it, resolve `baseRef` to a commit id and create the workspace at exactly that commit. */
  create(input: CreateInput): Promise<{ workspace: Workspace; base: ResolvedBase }>;
  /** Publish the agent's finished commits on `agent/<task-id>`. The caller has quiesced the session's group. */
  checkpoint(ws: Workspace): Promise<void>;
  /**
   * The only way a workspace is removed (nothing cleans up automatically): check that the session's process group has
   * no live member (it never sends a signal), checkpoint, delete the allowlisted ignored output, then the driver's
   * strict `destroy`. The branch is kept; it is the task's output.
   * Throws, leaving the workspace in place, if the state is wrong, the group is alive, or anything else
   * (an ignored `.env`, uncommitted work) would be lost.
   */
  cleanup(input: CleanupInput): Promise<void>;
}

/**
 * Delete the ignored files that sit under an allowlisted directory name (a file that merely has such a name is not build output) (at any depth: monorepos keep one
 * node_modules per package). The exact paths are worked out from git's list of ignored files and handed to
 * `git clean -fdX` as literal pathspecs. Not as globs: git treats an ignored directory as matching a wildcard
 * pathspec, so a recursive glob for node_modules would also delete `.jj/`. `-X` removes ignored files only, so tracked and
 * untracked-but-not-ignored files are never touched; `.git` and `.jj` are never candidates.
 */
async function removeBuildOutput(wsPath: string, names: string[]): Promise<void> {
  const allowed = new Set(names);
  const listed = await gitChecked(["ls-files", "-z", "--others", "--ignored", "--exclude-standard"], wsPath, LISTING);
  const targets = new Set<string>();
  for (const file of listed.split("\0")) {
    if (file === "") continue;
    const parts = file.split("/");
    if (parts[0] === ".git" || parts[0] === ".jj") continue;
    const at = parts.findIndex((p, i) => i < parts.length - 1 && allowed.has(p)); // directories only: not the file itself
    if (at >= 0) targets.add(parts.slice(0, at + 1).join("/"));
  }
  const paths = [...targets];
  for (let i = 0; i < paths.length; i += 200) {
    await gitChecked(["--literal-pathspecs", "clean", "-fdXq", "--", ...paths.slice(i, i + 200)], wsPath);
  }
}

/**
 * A `git worktree add` killed midway leaves its registration locked ("initializing"); neither `worktree remove`,
 * `prune` nor `branch -D` will touch it. Unlock the registration of exactly this path (no other task's).
 */
async function unlockRegistration(mirror: string, path: string): Promise<void> {
  const listing = await gitChecked(["worktree", "list", "--porcelain"], mirror, LISTING);
  for (const block of listing.split("\n\n")) {
    const rows = block.split("\n");
    if (rows[0] === `worktree ${path}` && rows.some((r) => r === "locked" || r.startsWith("locked "))) {
      await gitChecked(["worktree", "unlock", "--", path], mirror);
    }
  }
}

const SAFE_NAME = /^[A-Za-z0-9._-]+$/u;

export function createWorkspaceManager(opts: WorkspaceManagerOptions): WorkspaceManager {
  const checkoutsDir = resolve(opts.checkoutsDir);
  const wsRoot = resolve(opts.worktreesDir);
  const driver = opts.driver ?? createWorkspaceDriver({ root: wsRoot, prefer: opts.prefer ?? "auto" });
  const cleanNames = opts.cleanNames ?? DEFAULT_CLEAN_NAMES;
  for (const n of cleanNames) {
    if (!SAFE_NAME.test(n) || n === "." || n === ".." || n === ".git" || n === ".jj") {
      throw new Error(`invalid cleanup name ${JSON.stringify(n)}: a plain directory name is required`);
    }
  }

  /** The driver `create` picks for a mirror (always bare): needed to rebuild a handle that was never saved. */
  let kind: Promise<"jj" | "worktree"> | undefined;
  const driverKind = () =>
    (kind ??= (async () => {
      const prefer = opts.prefer ?? "auto";
      if (prefer !== "auto") return prefer;
      return jjUnsupportedReason(await probeTools()) ? "worktree" : "jj";
    })());

  /** The path is derived from the task id, never read from a stored handle, before anything is removed. */
  const ownedPath = (taskId: string) => {
    assertTaskId(taskId);
    return join(wsRoot, taskId);
  };

  /**
   * Remove what a create that died halfway left: the registered workspace, the bookmark/branch and the directory.
   * The directory may exist without being registered (nothing can destroy that), so a failed destroy is followed by
   * deleting the directory, which this daemon owns, and a second destroy.
   */
  async function recoverPartial(taskId: string, mirror: string): Promise<void> {
    const path = ownedPath(taskId);
    const handle = reconstructWorkspace({ driver: await driverKind(), root: wsRoot, taskId, repoPath: mirror });
    await unlockRegistration(mirror, path);
    const destroy = () => driver.destroy(handle, { discardChanges: true, deleteBranch: true });
    let destroyFailed = false;
    try {
      await destroy();
    } catch {
      destroyFailed = true;
    }
    if (
      destroyFailed ||
      (await stat(path).then(
        () => true,
        () => false,
      ))
    ) {
      await rm(path, { recursive: true, force: true });
      await destroy();
    }
  }

  return {
    driver,

    async create({ taskId, repo, baseRef, recover }) {
      ownedPath(taskId);
      const mirror = await ensureMirror(checkoutsDir, repo);
      await fetchMirror(mirror);
      const base = await resolveBase(mirror, baseRef);
      if (recover) await recoverPartial(taskId, mirror);
      // The pinned commit id, never the name: a branch that moves between resolving and creating cannot change the base.
      const workspace = await driver.create({ taskId, repoPath: mirror, baseRef: base.commit });
      return { workspace, base };
    },

    checkpoint: (ws) => driver.checkpoint(ws),

    async cleanup({ state, workspace, pgid }) {
      if (!(CLEANABLE_STATES as readonly string[]).includes(state)) {
        throw new Error(
          `refusing to clean up workspace ${workspace.taskId}: session state is ${JSON.stringify(state)}, need closed or interrupted`,
        );
      }
      if (workspace.path !== ownedPath(workspace.taskId)) {
        throw new Error(`refusing to clean up ${workspace.path}: not the workspace path of task ${workspace.taskId}`);
      }
      // Cleanup can run long after the session ended, when the stored pgid may name an unrelated group: it never
      // signals. The session runner kills the group when the child ends (where the process identity is known).
      if (pgid !== null) {
        const live = liveGroupMembers(pgid);
        if (live.length > 0) {
          throw new Error(
            `process group ${pgid} still has live processes (pids ${live.join(", ")}): the session is still running or the pgid was reused; workspace left alone`,
          );
        }
      }
      if (
        await stat(workspace.path).then(
          () => true,
          () => false,
        )
      ) {
        await driver.checkpoint(workspace);
        await removeBuildOutput(workspace.path, cleanNames);
      }
      await driver.destroy(workspace); // strict: no discardChanges, no deleteBranch
    },
  };
}
