import type {
  AgentEvent,
  AgentReply,
  BranchName,
  CommitId,
  ExecutionId,
  GitRef,
  IdempotencyKey,
  JobFinishedParams,
  JobPublishingParams,
  JobStartedParams,
  LeaseGrant,
  RepositoryUrl,
  Usage,
  WorkspaceMeta,
} from "@nirvana/wire";
import type { Content } from "../../lib/content.ts";
import type { Log } from "../../lib/log.ts";
import type { TarFile } from "../../lib/tar.ts";
import type { RetryPolicy, Time } from "../../lib/timing.ts";
import type { CheckpointTransfer, SessionFile } from "../checkpoints";
import type { HeldLease } from "../leases";
import type { Forge, Repository } from "../publishing";

export interface ExecutionSettings {
  /** Those that this worker has. */
  readonly agents: readonly string[];
  readonly retry: RetryPolicy;
}

/** Everything outside of the worker that an execution uses. */
export interface Effects {
  readonly time: Time;
  readonly log: Log;
  readonly keys: RequestKeys;
  readonly journal: WorkJournal;
  readonly environment: ExecutionEnvironment;
  readonly repository: Repository;
  readonly forge: Forge;
  readonly transfer: CheckpointTransfer;
}

export interface RequestKeys {
  next(): IdempotencyKey;
}

/** The work in flight. It outlives the worker. */
export interface WorkJournal {
  /** The oldest first. */
  entries(): Promise<readonly ExecutionRecord[]>;
  /** Replaces the record as a whole with what it is when this is called. */
  save(record: ExecutionRecord): Promise<void>;
  remove(execution: ExecutionId): Promise<void>;
}

/** Names a run from before it starts, also after a restart. */
export type RunRef = string & { readonly __brand: "RunRef" };
/** Names what was in a workspace, for as long as that exists. */
export type SnapshotRef = string & { readonly __brand: "SnapshotRef" };

export interface WorkspaceRequest {
  readonly execution: ExecutionId;
  readonly repo: RepositoryUrl;
  readonly base: CommitId;
  /** What the base was resolved from. */
  readonly baseRef: GitRef;
  readonly branch: BranchName;
}

interface AgentRequest {
  readonly execution: ExecutionId;
  readonly agent: string;
  readonly prompt: string;
  /** The session to go on with. A new one otherwise. */
  readonly session?: string;
  /** What the agent is told first, about how its last run ended. */
  readonly steer?: string;
}

export interface JobRun extends AgentRequest {
  readonly role: "job";
  readonly model?: string;
  readonly thinkingEffort?: string;
  readonly reply?: AgentReply;
}

export interface PublishingRun extends AgentRequest {
  readonly role: "publishing";
  readonly workExecution: ExecutionId;
  readonly branch: BranchName;
}

/** What is in a workspace. Whether that is as it should be is for the worker to say. */
export interface WorkspaceFacts {
  readonly differsFromBase: boolean;
  readonly deletedFromBase: readonly string[];
  readonly uncommittedPaths: readonly string[];
  readonly untrackedPaths: readonly string[];
  readonly conflictedPaths: readonly string[];
  readonly branchTip: CommitId | null;
  readonly head: { readonly commit: CommitId; readonly message: string; readonly isDescendantOfBase: boolean } | null;
}

export interface WorkspaceSnapshot {
  readonly ref: SnapshotRef;
  readonly facts: WorkspaceFacts;
}

/** What the work of the publishing agent is judged by. All of it follows from the snapshot and the base. */
export type BaselineFacts = Pick<WorkspaceFacts, "differsFromBase" | "deletedFromBase">;

export interface PublicationFacts extends WorkspaceFacts {
  readonly deletedSinceSnapshot: readonly string[];
}

/** Where agents work: it isolates workspaces, and runs agents in them. */
export interface ExecutionEnvironment {
  /** Replaces what an earlier attempt has left behind. */
  prepare(request: WorkspaceRequest): Promise<WorkspaceMeta>;
  /** Puts the files of an agent session where the job agent finds them. */
  restoreSession(execution: ExecutionId, files: AsyncIterable<TarFile>): Promise<void>;

  /** Names a run. Nothing of it starts. */
  reserve(request: JobRun | PublishingRun): Promise<RunRef>;
  /** Starts the run. The events end when it has, and fail when one breaks the contract. */
  begin(run: RunRef): AsyncIterable<AgentEvent>;
  /** When the run has last written to its session, in milliseconds since the epoch, or 0. */
  lastWrite(run: RunRef): Promise<number>;
  /** Asks the harness to end the run by itself, and gives it a moment to. */
  abort(run: RunRef): Promise<void>;
  /** Resolves when nothing of the run is left, also when it has never started or was stopped before. */
  stop(run: RunRef): Promise<void>;

  snapshot(execution: ExecutionId): Promise<WorkspaceSnapshot>;
  facts(execution: ExecutionId): Promise<WorkspaceFacts>;
  /** What a snapshot that was made before says about the base. Rejects when it is gone. */
  compare(execution: ExecutionId, snapshot: SnapshotRef): Promise<BaselineFacts>;
  inspect(execution: ExecutionId, baseline: SnapshotRef): Promise<PublicationFacts>;
  /** Sets the branch to its base, and the files to those of the snapshot. */
  reset(execution: ExecutionId, baseline: SnapshotRef): Promise<void>;
  /** Sets the branch and the files to a commit. */
  checkout(execution: ExecutionId, commit: CommitId): Promise<void>;

  /** The files that the job agent has written. The session is null when it has not reported one. */
  transcript(execution: ExecutionId, session: string | null): Promise<readonly SessionFile[]>;
  /** The commits from the base to the head, as a git bundle. */
  exportWork(execution: ExecutionId, base: CommitId, head: CommitId): Promise<Content>;
  /** Removes all that there is of the execution here. */
  destroy(execution: ExecutionId): Promise<void>;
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
  /** Set with the reservation of the first run. */
  isStarted: boolean;
  sessionId: string | null;
  /** In a row, without new progress. */
  resumes: number;
  /** Why the last run was stopped, when a tool call hung. The next one is told. */
  steer: string | null;
  usage: Usage;
  /** What the agent has last said, other than its outcome. */
  lastMessage: string | null;
  end: AgentEnd | null;
}

/** A run that may have to be stopped. */
export interface RunRecord {
  readonly ref: RunRef;
  /** Set before the run is stopped. */
  stopReason: "outcome" | "hung" | "ended" | "cancelled" | "lost" | "stopping" | null;
}

/** A report that was not answered yet. */
export type PendingReport =
  | { readonly method: "job_started"; readonly params: JobStartedParams }
  | { readonly method: "job_publishing"; readonly params: JobPublishingParams };

/** How far the work has been published. It continues from here after a restart. */
export interface Publication {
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

/** The work in flight, as it is in the journal. A lost execution has none. */
export interface ExecutionRecord {
  /** Which form the record has, for the versions of the worker after this one. */
  readonly format: 2;
  readonly grant: LeaseGrant;
  readonly leaseTtl: number;
  readonly agent: string;
  /** One for each report, however often it is sent. */
  readonly keys: { readonly started: IdempotencyKey; readonly publishing: IdempotencyKey; readonly finished: IdempotencyKey };
  /** From before a run starts until it has stopped. What it came to is in `job` and `publication`. */
  jobRun: RunRecord | null;
  publishingRun: RunRecord | null;
  /** The agent that does the work. In a takeover, its outcome as the checkpoint has it. */
  readonly job: AgentRuns;
  /** What the job agent left behind. Nothing in it may be missing later. */
  baseline: {
    readonly ref: SnapshotRef;
    /** Null in a record of the version before, which did not keep them. */
    readonly facts: BaselineFacts | null;
  } | null;
  readonly publication: Publication;
  /** Null until it is complete. */
  workspace: WorkspaceMeta | null;
  /** The branch that a new pull request goes into, once it is known. */
  destination: BranchName | null;
  /** The control plane has answered job_started. */
  isReported: boolean;
  unanswered: PendingReport | null;
  /** The final report, saved before workspace cleanup and sent after it. */
  settlement: JobFinishedParams | null;
}

/** One job execution on this worker. */
export interface Execution {
  readonly settings: ExecutionSettings;
  readonly effects: Effects;
  readonly lease: HeldLease;
  readonly record: ExecutionRecord;
  /** Aborted when the worker is told to stop. The execution then goes on after the next start. */
  readonly stopping: AbortSignal;
  /** Settles when the last save has, whatever came of it. */
  saving: Promise<void>;
}

/** Where a workspace starts, and the branch that its work goes to. */
export type WorkspaceSource = Pick<WorkspaceRequest, "branch" | "base" | "baseRef">;

export type AgentTask =
  | { readonly role: "job" }
  | { readonly role: "publishing"; readonly prompt: string; readonly work: ExecutionId; readonly branch: BranchName };
