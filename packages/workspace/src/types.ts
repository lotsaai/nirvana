/**
 * A workspace is an isolated directory an agent session works in. It is plain,
 * JSON-serializable data so it can be persisted and handed to a later process
 * (e.g. to resume a session in the same place after a crash). Handles are routed
 * to their driver by `driver`, so the choice is per workspace, not per process.
 */
export type Workspace = WorktreeWorkspace | JjWorkspace;

interface WorkspaceBase {
  taskId: string;
  /** Absolute path the agent works in. */
  path: string;
  /** Branch (jj: bookmark) checked out in the workspace, `agent/<taskId>`. */
  branch: string;
  /** Repository the workspace was created from. */
  repoPath: string;
  /** Ref the branch was created from, resolved to a commit sha. */
  baseSha: string;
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
  /** The jj workspace name: `task-<taskId>` (never "default", which the hub itself owns). */
  workspaceName: string;
}

export interface CreateWorkspaceOptions {
  taskId: string;
  repoPath: string;
  baseRef: string;
}

export interface DestroyWorkspaceOptions {
  /** Also delete the `agent/<taskId>` branch. Default false: the branch holds the agent's work. */
  deleteBranch?: boolean;
  /**
   * Remove the worktree even if it holds uncommitted or untracked changes. Default false: destroy refuses,
   * so an agent's unsaved work is never dropped silently.
   */
  discardChanges?: boolean;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The command exceeded its timeout and was killed. `code` is then the kill status, not a real exit code. */
  timedOut: boolean;
  /** stdout or stderr exceeded maxOutputBytes and was cut (a marker is appended to the cut stream). */
  truncated: boolean;
  /** stdout alone exceeded maxOutputBytes and was cut. */
  stdoutTruncated: boolean;
}

export interface ExecOptions {
  /** Default 10 minutes. */
  timeoutMs?: number;
  /** Per stream. Default 1 MiB. */
  maxOutputBytes?: number;
}

/**
 * Precondition for `destroy` and `checkpoint`: no live session process is running in the workspace. The checks
 * look at the files once and are not atomic against a writer; the daemon kills the session's process group
 * before calling either. Quiescing is the caller's job and is not enforced here.
 */
export interface WorkspaceDriver {
  create(opts: CreateWorkspaceOptions): Promise<Workspace>;
  /**
   * Remove the workspace. Without `discardChanges` it refuses (throws, deleting nothing) when anything would not
   * be safely reachable from a ref afterwards. Idempotent: an already-removed workspace is not an error.
   */
  destroy(ws: Workspace, opts?: DestroyWorkspaceOptions): Promise<void>;
  /**
   * Publish the agent's finished commits on `agent/<taskId>` (fast-forward only; never moves a branch backwards
   * or sideways, never touches uncommitted files). Call it after a session ends. A no-op for git-worktree handles,
   * whose commits are already on the branch.
   */
  checkpoint(ws: Workspace): Promise<void>;
  /**
   * Run a command in the workspace with a minimal environment (see safeEnv). The worker's own secrets are
   * never inherited; pass anything the command needs in `env`.
   */
  exec(ws: Workspace, argv: string[], env?: Record<string, string>, opts?: ExecOptions): Promise<ExecResult>;
}
