import type {
  BranchName,
  CommitId,
  ExecutionId,
  IdempotencyKey,
  LeaseGrant,
  Usage,
  WorkerResultInputValid,
  WorkspaceMeta,
} from "@nirvana/wire";
import type { ProcessIdentity } from "../../lib/processes.ts";
import type { RetryPolicy } from "../../lib/timing.ts";
import type { HeldLease } from "../leases";

export interface ExecutionSettings {
  readonly dataDir: string;
  readonly driver: WorkspaceMeta["driver"];
  /** Those that this worker has. */
  readonly agents: readonly string[];
  readonly agentBin: string;
  readonly forgeUrl: string;
  readonly retry: RetryPolicy;
}

/** The outcome of an agent, with which it has work to publish. */
export type FinishedEnd =
  | { readonly kind: "completed"; readonly summary: string }
  | { readonly kind: "question"; readonly id: string; readonly text: string };
/** The harness has reported an error, or the worker has found that the session cannot come to an outcome. */
export type FailedEnd = { readonly kind: "failed"; readonly reason: string };
export type AgentEnd = FinishedEnd | FailedEnd;

/** One agent session, with the runs that it took. */
export interface AgentRuns {
  /** Set before the first run starts. */
  isStarted: boolean;
  sessionId: string | null;
  /** In a row, without new progress. */
  resumes: number;
  /** Why the last run was stopped, when a tool call hung. The next one is told. */
  steer: string | null;
  usage: Usage;
  end: AgentEnd | null;
}

/** How far the work has been published. It continues from here after a restart. */
export interface Publication {
  /** What the job agent left behind, as a tree or commit. Nothing in it may be missing later. */
  snapshot: string | null;
  /** The publishing agent that is at work. */
  publisher: AgentRuns | null;
  /** What is published, once it is settled. There is no commit when nothing has changed. */
  message: string | null;
  commit: CommitId | null;
  /** The checkpoint is in the object storage, and is not changed any more. */
  isUploaded: boolean;
  /** The control plane has accepted the checkpoint. */
  isStored: boolean;
  /** The commit is on the branch upstream. */
  isPushed: boolean;
  /** The step that has failed last and has not succeeded since, or that has yet to be done before the next push. */
  stage: string | null;
  /** Of this stage, in a row. */
  retries: number;
  /** Why the publication was given up. No restart tries it again. */
  failure: string | null;
}

/** The work in flight, as it is on disk. A lost execution has none. */
export interface ExecutionRecord {
  readonly grant: LeaseGrant;
  /** The leader of the process group in which the agent runs, by which a restarted worker finds it. */
  process: ProcessIdentity | null;
  readonly leaseTtl: number;
  readonly agent: string;
  /** One for each report, however often it is sent. */
  readonly keys: { readonly started: IdempotencyKey; readonly publishing: IdempotencyKey; readonly finished: IdempotencyKey };
  /** The agent that does the work. In a takeover, its outcome as the checkpoint has it. */
  readonly job: AgentRuns;
  readonly publication: Publication;
  /** Set before it is made, so that what there is of it can be removed. */
  workspace: WorkspaceMeta | null;
  /** The workspace is complete. */
  isWorkspaceReady: boolean;
  /** The control plane has answered job_started. */
  isReported: boolean;
  result: WorkerResultInputValid | null;
}

/** One job execution on this worker. */
export interface Execution {
  readonly settings: ExecutionSettings;
  readonly lease: HeldLease;
  readonly record: ExecutionRecord;
  /** Aborted when the worker is told to stop. The execution then goes on after the next start. */
  readonly stopping: AbortSignal;
}

/** Where a workspace starts, and the branch that its work goes to. */
export type WorkspaceSource = Pick<WorkspaceMeta, "branch" | "baseSha" | "baseRef">;

export type AgentTask =
  | { readonly role: "job" }
  | { readonly role: "publishing"; readonly prompt: string; readonly work: ExecutionId; readonly branch: BranchName };
