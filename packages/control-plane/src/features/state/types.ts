import type {
  Comment,
  CommentId,
  ExecutionId,
  IdempotencyKey,
  JobId,
  JobStatus,
  LeaseId,
  SubscriptionId,
  Timestamp,
  WorkerId,
} from "@nirvana/wire";
import type { CheckpointAccess } from "../checkpoints";
import type { Connections, StagedChange } from "../connections";
import type { JobRecord } from "../jobs";
import type { Attempt, LeaseSettings } from "../leases";
import type { StoredQuestion } from "../questions";
import type { Worker } from "../workers";

/** Access to records, and no decision about them. No list has an order that means anything. */
export interface ControlRecords {
  worker(id: WorkerId): Worker | null;
  workerByTokenHash(hash: string): Worker | null;
  workers(): readonly Worker[];
  saveWorker(worker: Worker): void;

  job(id: JobId): JobRecord | null;
  jobByKey(key: IdempotencyKey): JobRecord | null;
  jobs(): readonly JobRecord[];
  jobsWithStatus(statuses: readonly JobStatus[]): readonly JobRecord[];
  saveJob(record: JobRecord): void;
  /** Its key goes with it. */
  deleteJob(id: JobId): void;

  /** A lease and its execution are one record, because neither exists without the other. */
  attempt(id: ExecutionId): Attempt | null;
  attemptByLease(id: LeaseId): Attempt | null;
  attemptsOf(job: JobId): readonly Attempt[];
  /** Those whose lease is active or expired. */
  unreleasedAttempts(): readonly Attempt[];
  saveAttempt(attempt: Attempt): void;

  comment(id: CommentId): Comment | null;
  commentsOf(job: JobId): readonly Comment[];
  saveComment(comment: Comment): void;
  question(job: JobId): StoredQuestion | null;
  questions(): readonly StoredQuestion[];
  saveQuestion(question: StoredQuestion): void;

  /** The times of the last announcements. */
  announcements(): readonly Timestamp[];
  saveAnnouncements(times: readonly Timestamp[]): void;
}

export interface ControlState {
  /**
   * Runs the operation as one atomic step. What it saved is kept when it returns, and undone when it throws or returns
   * a promise. The records cannot be used after that.
   */
  transaction<T>(operation: (records: ControlRecords) => T): Promise<T>;
}

/** Makes every id. Each is greater than all that were made before. */
export interface ControlIdentities {
  newWorkerId(): WorkerId;
  newJobId(): JobId;
  newLeaseId(): LeaseId;
  newExecutionId(): ExecutionId;
  newCommentId(): CommentId;
  newSubscriptionId(): SubscriptionId;
  newWorkerToken(): string;
}

/** One request while it is decided. */
export interface Operation {
  readonly records: ControlRecords;
  readonly now: Date;
  readonly settings: LeaseSettings;
  readonly identities: ControlIdentities;
  readonly checkpoints: CheckpointAccess;
  readonly connections: Connections;
  /** Takes a change of the connections along: it is undone when the records are not kept. */
  stage(change: StagedChange): void;
  /** What others notice of the operation. It happens once the records are kept. */
  afterCommit(action: () => void): void;
}
