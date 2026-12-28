/** Validated values. The same brands as in the control plane's contract. */
export type ExecutionId = string & { readonly __brand: "ExecutionId" };
export type CommitId = string & { readonly __brand: "CommitId" };
export type BranchName = string & { readonly __brand: "BranchName" };

/**
 * A workspace is an isolated directory an agent session works in. It is plain,
 * JSON-serializable data so it can be persisted and handed to a later process
 * (e.g. to resume a session in the same place after a crash). Handles are routed
 * to their driver by `driver`, so the choice is per workspace, not per process.
 */
export type Workspace = WorktreeWorkspace | JjWorkspace;

interface WorkspaceBase {
  executionId: ExecutionId;
  /** Absolute path the agent works in. */
  path: string;
  /** Branch (jj: bookmark) checked out in the workspace, `nirvana-execution-<executionId>`. */
  branch: BranchName;
  /** Repository the workspace was created from. */
  repoPath: string;
  /** Ref the branch was created from, resolved to a commit sha. */
  baseSha: CommitId;
}

/** A plain git worktree of `repoPath`. */
export interface WorktreeWorkspace extends WorkspaceBase {
  driver: "worktree";
}

/** A colocated jj workspace (also a real git worktree of `repoPath`, so agents can use plain git in it). */
export interface JjWorkspace extends WorkspaceBase {
  driver: "jj";
  /** The jj repo ("hub") backed by `repoPath` that owns this workspace. */
  hubPath: string;
  /** The jj workspace name: `exec-<executionId>` (never "default", which the hub itself owns). */
  workspaceName: string;
}

export interface CreateWorkspaceOptions {
  executionId: ExecutionId;
  repoPath: string;
  baseRef: string;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** The caller must stop all execution processes before checkpoint or destruction. */
export interface WorkspaceDriver {
  create(opts: CreateWorkspaceOptions): Promise<Workspace>;
  /** Discard the workspace and its private branch, including unsaved work. Safe to repeat. */
  destroy(ws: Workspace): Promise<void>;
  /**
   * Publish the agent's finished commits on `nirvana-execution-<executionId>` (fast-forward only; never moves a branch backwards
   * or sideways, never touches uncommitted files). Call it after a session ends. A no-op for git-worktree handles,
   * whose commits are already on the branch.
   */
  checkpoint(ws: Workspace): Promise<void>;
}
