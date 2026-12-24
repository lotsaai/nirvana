import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  assertExecutionId,
  createWorkspaceDriver,
  jjUnsupportedReason,
  probeTools,
  reconstructWorkspace,
  type Workspace,
  type ExecutionId,
} from "@nirvana/workspace";
import { gitChecked, LISTING } from "./git.ts";
import { resolveBase, type ResolvedBase } from "./mirror.ts";

export type WorkspaceSettings = {
  /** Workspaces (and jj hubs) live here, one per job execution id. */
  worktreesDir: string;
  /** Default "auto": jj when the tools allow it, else the fallback. */
  prefer?: "auto" | "jj" | "worktree";
};

export type CreateInput = {
  executionId: ExecutionId;
  /** The mirror, already fetched: the caller's checks and the workspace use the same fetched state. */
  mirror: string;
  baseRef: string;
  /**
   * An earlier create was interrupted: undo it first. Only valid while no agent has run in the workspace, because it
   * discards whatever it finds.
   */
  recover?: boolean;
};

/**
 * A `git worktree add` killed midway leaves its registration locked ("initializing"); neither `worktree remove`,
 * `prune` nor `branch -D` will touch it. Unlock the registration of exactly this path (no other job execution's).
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

const driverFor = ({ worktreesDir, prefer = "auto" }: WorkspaceSettings) => createWorkspaceDriver({ root: resolve(worktreesDir), prefer });

/** The driver that `createWorkspace` picks for a mirror: needed to rebuild a handle that was never saved. */
async function driverKind({ prefer = "auto" }: WorkspaceSettings): Promise<"jj" | "worktree"> {
  if (prefer !== "auto") return prefer;
  return jjUnsupportedReason(await probeTools()) ? "worktree" : "jj";
}

/** Resolve `baseRef` to a commit id in the mirror and create the workspace at exactly that commit. */
export async function createWorkspace(
  settings: WorkspaceSettings,
  { executionId, mirror, baseRef, recover }: CreateInput,
): Promise<{ workspace: Workspace; base: ResolvedBase }> {
  assertExecutionId(executionId);
  const base = await resolveBase(mirror, baseRef);
  if (recover) await removeUnrecorded(settings, executionId, mirror);
  // The commit id, never the name: a branch that moves between resolving and creating cannot change the base.
  const workspace = await driverFor(settings).create({ executionId, repoPath: mirror, baseRef: base.commit });
  return { workspace, base };
}

/** Remove what is left of a create that was interrupted before its workspace was recorded. */
export async function removeUnrecorded(settings: WorkspaceSettings, executionId: ExecutionId, mirror: string): Promise<void> {
  const driver = await driverKind(settings);
  await removeWorkspace(settings, reconstructWorkspace({ driver, root: settings.worktreesDir, executionId, repoPath: mirror }));
}

/** Record the last commit of the workspace. No process of the job execution may be running. */
export const checkpointWorkspace = (settings: WorkspaceSettings, ws: Workspace): Promise<void> => driverFor(settings).checkpoint(ws);

/**
 * Delete the workspace and its branch, including unsaved work. The caller has pushed what is to be kept, and no process
 * of the job execution is running. Repeating it is safe, and it also removes what an interrupted create or remove left:
 * a directory that is not registered makes the destroy fail, so it is deleted and the destroy repeated.
 */
export async function removeWorkspace(settings: WorkspaceSettings, ws: Workspace): Promise<void> {
  assertExecutionId(ws.executionId);
  // Derived from the job execution id, never taken from a stored handle.
  const path = join(resolve(settings.worktreesDir), ws.executionId);
  if (ws.path !== path) throw new Error(`refusing to remove ${ws.path}: not the workspace of job execution ${ws.executionId}`);
  await unlockRegistration(ws.repoPath, path);
  const destroy = () => driverFor(settings).destroy(ws, { discardChanges: true, deleteBranch: true });
  const failed = await destroy().then(
    () => false,
    () => true,
  );
  if (failed || existsSync(path)) {
    await rm(path, { recursive: true, force: true });
    await destroy();
  }
}
