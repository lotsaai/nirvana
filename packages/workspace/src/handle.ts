import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import { assertExecutionId, commitId } from "./validators.ts";
import type { Workspace, CommitId, ExecutionId } from "./types.ts";

/** What `reconstructWorkspace` puts in `baseSha` when the real one is not known (only fit for `discardChanges`). */
export const UNKNOWN_BASE_SHA = commitId("0".repeat(40));

/**
 * Where the jj driver keeps the hub (the jj repo backed by `repoPath`) for a driver rooted at `root`. The driver
 * derives it with this function, so callers that must find a hub without a saved handle do not duplicate the rule.
 */
export function jjHubPath(root: string, repoPath: string): string {
  return join(resolve(root), ".hub", createHash("sha256").update(resolve(repoPath)).digest("hex").slice(0, 16));
}

export interface ReconstructWorkspaceOptions {
  driver: "jj" | "worktree";
  /** The `root` the driver was created with. */
  root: string;
  executionId: ExecutionId;
  repoPath: string;
  /** Default `UNKNOWN_BASE_SHA`: the handle may then be used to destroy with `discardChanges`, nothing else. */
  baseSha?: CommitId;
}

/**
 * Rebuild the handle `create` returns, from what a caller knows without it: for recovering a create that died
 * before its handle was saved. With the real `baseSha` the result equals what `create` returned.
 */
export function reconstructWorkspace(o: ReconstructWorkspaceOptions): Workspace {
  assertExecutionId(o.executionId);
  const base = {
    executionId: o.executionId,
    path: join(resolve(o.root), o.executionId),
    branch: `nirvana-execution-${o.executionId}`,
    repoPath: resolve(o.repoPath),
    baseSha: o.baseSha ?? UNKNOWN_BASE_SHA,
  };
  if (o.driver === "worktree") return { driver: "worktree", ...base };
  return { driver: "jj", ...base, hubPath: jjHubPath(o.root, o.repoPath), workspaceName: `exec-${o.executionId}` };
}
