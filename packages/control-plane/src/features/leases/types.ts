import type {
  BranchName,
  CommitId,
  ExecutionId,
  IdempotencyKey,
  JobId,
  LeaseId,
  PullRequestUrl,
  ReleaseReason,
  ResultEnvelope,
  Timestamp,
  WorkerId,
  WorkspaceMeta,
} from "@nirvana/wire";
import type { AnnouncementRate } from "../connections";

/** In seconds. */
export interface LeaseSettings {
  readonly leaseTtl: number;
  readonly checkpointUrlTtl: number;
  readonly announcements: AnnouncementRate;
}

/** A lease and its execution. A claim makes both, and neither exists without the other. */
export interface Attempt {
  readonly id: ExecutionId;
  readonly leaseId: LeaseId;
  readonly job: JobId;
  readonly worker: WorkerId;
  readonly createdAt: Timestamp;
  /** Whose checkpoint the holder may download: the execution that asked, or the one whose publication it recovers. */
  readonly source: ExecutionId | null;
  /** An expired lease can be revived until it is released, which has a reason. */
  readonly lease: "active" | "expired" | ReleaseReason;
  readonly expiresAt: Timestamp;
  readonly lastActivityAt: Timestamp;
  /** Each report that was accepted, with its key. */
  readonly started: Started | null;
  readonly published: { readonly key: IdempotencyKey; readonly at: Timestamp } | null;
  readonly finished: Finished | null;
}

export interface Started {
  readonly key: IdempotencyKey;
  readonly agent: string;
  readonly agentSessionId: string;
  readonly workspace: WorkspaceMeta;
}

export interface Settlement {
  readonly branch: BranchName | null;
  readonly commit: CommitId | null;
  readonly pr: PullRequestUrl | null;
  readonly result: ResultEnvelope;
}

export interface Finished extends Settlement {
  readonly key: IdempotencyKey;
}
