/**
 * A workspace is an isolated directory an agent session works in. It is plain,
 * JSON-serializable data so it can be persisted and handed to a later process
 * (e.g. to resume a session in the same place after a crash).
 */
export interface Workspace {
  driver: "worktree";
  taskId: string;
  /** Absolute path the agent works in. */
  path: string;
  /** Branch checked out in the workspace. */
  branch: string;
  /** Repository the workspace was created from. */
  repoPath: string;
  /** Ref the branch was created from, resolved to a commit sha. */
  baseSha: string;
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

export interface WorkspaceDriver {
  create(opts: CreateWorkspaceOptions): Promise<Workspace>;
  destroy(ws: Workspace, opts?: DestroyWorkspaceOptions): Promise<void>;
  /**
   * Run a command in the workspace with a minimal environment (see safeEnv). The worker's own secrets are
   * never inherited; pass anything the command needs in `env`.
   */
  exec(ws: Workspace, argv: string[], env?: Record<string, string>, opts?: ExecOptions): Promise<ExecResult>;
}
