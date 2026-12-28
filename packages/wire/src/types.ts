/**
 * The payloads of docs/design/wire-v0.schema.json. A type admits exactly the states that its schema admits, so a value
 * that passed the validator of the same name has the type. Two schemas cannot be told apart in TypeScript from what
 * they contain: a number is not known to be an integer, nor an array to be non-empty.
 */

// Validated values. The constructors are in validators.ts.
export type JobId = string & { readonly __brand: "JobId" };
export type ExecutionId = string & { readonly __brand: "ExecutionId" };
export type LeaseId = string & { readonly __brand: "LeaseId" };
export type WorkerId = string & { readonly __brand: "WorkerId" };
export type CommentId = string & { readonly __brand: "CommentId" };
export type SubscriptionId = string & { readonly __brand: "SubscriptionId" };
export type IdempotencyKey = string & { readonly __brand: "IdempotencyKey" };
export type BranchName = string & { readonly __brand: "BranchName" };
export type CommitId = string & { readonly __brand: "CommitId" };
export type PullRequestUrl = string & { readonly __brand: "PullRequestUrl" };
export type RepositoryUrl = string & { readonly __brand: "RepositoryUrl" };
/** A branch, a tag or a full commit id. */
export type GitRef = string & { readonly __brand: "GitRef" };
export type Timestamp = string & { readonly __brand: "Timestamp" };

/** The input of a tool call belongs to the harness. It is opaque here: toolInputJson gives its text. */
export type ToolInput = object & { readonly __brand: "ToolInput" };

export type EmptyObject = { readonly [key: string]: never };

export interface SignedUrl {
  readonly url: string;
  readonly expires_at: Timestamp;
}

export type SimpleErrorReason =
  | "bad_request"
  | "unknown_method"
  | "transient_error"
  | "unauthorized"
  | "stale_lease"
  | "lease_expired"
  | "not_connected"
  | "bad_terminal"
  | "no_such_execution"
  | "not_found"
  | "already_answered"
  | "not_resumable"
  | "cannot_delete_claimed"
  | "already_open"
  | "closed";

export interface SimpleErrorData {
  readonly reason: SimpleErrorReason;
}

export interface PrConflictErrorData {
  readonly reason: "pr_conflict";
  readonly conflict_job_id: JobId;
}

export type ErrorData = SimpleErrorData | PrConflictErrorData;

export interface WorkerNotificationPayload {
  readonly type: "job_available" | "cancel";
}

export type WorkerType = "host" | "sandbox" | "cloudsandbox";
export type WorkerRole = "heavy" | "neutral" | "light";

export interface WorkerTags {
  readonly os: string;
  readonly arch: string;
  readonly agents: readonly string[];
  readonly type: WorkerType;
  readonly gpu?: string;
  readonly role?: WorkerRole;
}

export interface RequiredTags {
  readonly os?: readonly string[];
  readonly arch?: readonly string[];
  readonly agents?: readonly string[];
  readonly type?: readonly WorkerType[];
  readonly gpu?: readonly string[];
  readonly role?: readonly WorkerRole[];
}

export type JobStatus =
  | "queued"
  | "leased"
  | "running"
  | "publishing"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled"
  | "input_required";

export type ResultReason = "completed" | "failed" | "cancelled" | "input_required";
export type ReleaseReason = "finished" | "reassigned" | "cancelled";

export interface WorkspaceMeta {
  readonly driver: "jj" | "worktree";
  readonly path: string;
  readonly branch: BranchName;
  readonly repoPath: string;
  readonly baseSha: CommitId;
  readonly baseRef: GitRef;
}

export interface Usage {
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cost_usd?: number;
}

export interface QuestionItem {
  readonly text: string;
  readonly options?: readonly string[];
}

export interface QuestionInput {
  readonly id: string;
  readonly text: string;
}

export interface QuestionProjected {
  readonly id: string;
  readonly text: string;
  readonly branch?: BranchName;
  readonly commit: CommitId;
  readonly execution_id: ExecutionId;
}

/** Check 1: the structure only. Whether the fields fit the reason is decided at Check 7. */
export interface WorkerResultInputWire {
  readonly reason: ResultReason;
  readonly summary: string;
  readonly usage: Usage;
  readonly commit?: CommitId;
  readonly pr?: PullRequestUrl;
  readonly agent?: string;
  readonly question?: QuestionInput;
}

/** A pushed commit always has a pull request. A pull request can exist without a pushed commit. */
export type Publication =
  | { readonly commit: CommitId; readonly pr: PullRequestUrl }
  | { readonly commit?: never; readonly pr?: PullRequestUrl };

export type CompletedResultInput = {
  readonly reason: "completed";
  readonly summary: string;
  readonly usage: Usage;
  readonly agent?: never;
  readonly question?: never;
} & Publication;

export type InputRequiredResultInput = {
  readonly reason: "input_required";
  readonly summary: string;
  readonly usage: Usage;
  readonly question: QuestionInput;
  readonly agent?: never;
} & Publication;

export interface EndedResultInput {
  readonly reason: "failed" | "cancelled";
  readonly summary: string;
  readonly usage: Usage;
  readonly agent?: string;
  readonly commit?: never;
  readonly pr?: never;
  readonly question?: never;
}

/** Check 7. */
export type WorkerResultInputValid = CompletedResultInput | InputRequiredResultInput | EndedResultInput;

export interface CompletedEnvelope {
  readonly agent: string;
  readonly job: JobId;
  readonly reason: "completed";
  readonly summary: string;
  readonly usage: Usage;
  readonly agent_session_id: string;
  readonly pr?: PullRequestUrl;
  readonly commit?: CommitId;
  readonly question?: never;
}

export interface InputRequiredEnvelope {
  readonly agent: string;
  readonly job: JobId;
  readonly reason: "input_required";
  readonly summary: string;
  readonly usage: Usage;
  readonly agent_session_id: string;
  readonly pr?: PullRequestUrl;
  readonly question: QuestionProjected;
  readonly commit?: never;
}

export interface EndedEnvelope {
  readonly agent: string | null;
  readonly job: JobId;
  readonly reason: "failed" | "cancelled";
  readonly summary: string;
  readonly usage: Usage;
  readonly agent_session_id: string | null;
  readonly pr?: never;
  readonly commit?: never;
  readonly question?: never;
}

export type ResultEnvelope = CompletedEnvelope | InputRequiredEnvelope | EndedEnvelope;

/** What a job works on: an open pull request, or a base with an optional destination branch. */
export type JobTarget =
  | { readonly target_pr: PullRequestUrl; readonly target_branch: null; readonly base_ref: GitRef | null }
  | { readonly target_pr: null; readonly target_branch: BranchName | null; readonly base_ref: GitRef };

export type JobWith<Status extends JobStatus, ReplyId extends CommentId | null> = {
  readonly id: JobId;
  readonly title: string;
  readonly prompt: string;
  readonly repo: RepositoryUrl;
  readonly required_tags: RequiredTags;
  readonly model: string | null;
  readonly thinking_effort: string | null;
  readonly priority: number;
  readonly weight: number;
  readonly idle_timeout: number;
  readonly reply_id: ReplyId;
  readonly status: Status;
  readonly created_at: Timestamp;
} & JobTarget;

export type Job = JobWith<JobStatus, CommentId | null>;

export interface Execution {
  readonly id: ExecutionId;
  readonly job_id: JobId;
  readonly worker_id: WorkerId;
  readonly lease_id: LeaseId;
  readonly agent: string | null;
  readonly agent_session_id: string | null;
  readonly last_activity_at: Timestamp;
  readonly workspace: WorkspaceMeta | null;
  readonly publishing_at: Timestamp | null;
  readonly branch: BranchName | null;
  readonly commit: CommitId | null;
  readonly pr: PullRequestUrl | null;
  readonly result: ResultEnvelope | null;
  readonly created_at: Timestamp;
}

export interface Comment {
  readonly id: CommentId;
  readonly job_id: JobId;
  readonly author: "agent" | "admin";
  readonly text: string;
  readonly created_at: Timestamp;
}

export interface OpenQuestion {
  readonly comment_id: CommentId;
  readonly job_id: JobId;
  readonly question_id: string;
  readonly text: string;
  readonly created_at: Timestamp;
}

export interface WorkerSummary {
  readonly id: WorkerId;
  readonly host: string;
  readonly active: boolean;
  readonly version: string | null;
  readonly tags: WorkerTags | null;
  readonly capacity: number | null;
  readonly jobs: readonly JobId[];
}

export interface ResumeGrant {
  readonly execution_id: ExecutionId;
  readonly agent_session_id: string;
  readonly question: QuestionProjected;
  readonly reply: { readonly id: CommentId; readonly text: string };
  readonly checkpoint_download: SignedUrl;
}

export interface PublishingGrant {
  readonly work_execution_id: ExecutionId;
  readonly branch: BranchName;
  readonly checkpoint_download: SignedUrl;
}

interface LeaseGrantBase {
  readonly lease_id: LeaseId;
  readonly execution_id: ExecutionId;
  readonly expires_at: Timestamp;
  readonly checkpoint_upload: SignedUrl;
}

export interface NewWorkGrant extends LeaseGrantBase {
  readonly job: JobWith<"leased", null>;
  readonly resume?: never;
  readonly publishing?: never;
}

export interface ReplyContinuationGrant extends LeaseGrantBase {
  readonly job: JobWith<"leased", CommentId>;
  readonly resume: ResumeGrant;
  readonly publishing?: never;
}

export interface PublishingTakeoverGrant extends LeaseGrantBase {
  /** A continuation can be taken over too, so the reply says nothing here. */
  readonly job: JobWith<"publishing", CommentId | null>;
  readonly publishing: PublishingGrant;
  readonly resume?: never;
}

export type LeaseGrant = NewWorkGrant | ReplyContinuationGrant | PublishingTakeoverGrant;

export interface WorkerSubscribeParams {
  readonly version: string;
  readonly capacity: number;
  readonly tags: WorkerTags;
}

export interface WorkerUnsubscribeParams {
  readonly subscription: SubscriptionId;
}

export interface LeaseAcquireParams {
  readonly tags: WorkerTags;
  readonly capacity: number;
  readonly slots: number;
  readonly execution_ids: readonly ExecutionId[];
}

export interface LeaseAcquireResult {
  readonly lease_ttl: number;
  readonly notify_interval: number;
  readonly leases: readonly LeaseGrant[];
}

export interface LeaseRenewParams {
  readonly lease_ids: readonly LeaseId[];
}

export interface HeldLeaseEntry {
  readonly lease_id: LeaseId;
  readonly status: "active" | "cancelling";
  readonly expires_at: Timestamp;
  readonly checkpoint_upload: SignedUrl;
  readonly checkpoint_download?: SignedUrl;
}

export interface StaleLeaseEntry {
  readonly lease_id: LeaseId;
  readonly status: "stale";
  readonly expires_at?: never;
  readonly checkpoint_upload?: never;
  readonly checkpoint_download?: never;
}

export type LeaseRenewEntry = HeldLeaseEntry | StaleLeaseEntry;

export interface LeaseRenewResult {
  readonly leases: readonly LeaseRenewEntry[];
}

export interface JobStartedParams {
  readonly key: IdempotencyKey;
  readonly execution_id: ExecutionId;
  readonly lease_id: LeaseId;
  readonly agent: string;
  readonly agent_session_id: string;
  readonly workspace: WorkspaceMeta;
}

export interface JobStartedResult {
  readonly status: "ok" | "cancelling";
}

export interface JobPublishingParams {
  readonly key: IdempotencyKey;
  readonly execution_id: ExecutionId;
  readonly lease_id: LeaseId;
}

export interface JobFinishedParams {
  readonly key: IdempotencyKey;
  readonly execution_id: ExecutionId;
  readonly lease_id: LeaseId;
  readonly result: WorkerResultInputWire;
}

export type CheckpointEnd =
  | { readonly kind: "completed" | "failed"; readonly summary: string; readonly usage: Usage }
  | { readonly kind: "question"; readonly id: string; readonly text: string; readonly usage: Usage };

export interface CheckpointResult {
  readonly agent: string;
  readonly agent_session_id: string;
  readonly end: CheckpointEnd;
}

/** The id after which a page starts is that of the listed kind. */
export interface PageParams<Id extends JobId | CommentId | WorkerId = JobId | CommentId | WorkerId> {
  readonly after?: Id;
  readonly limit?: number;
}

export type JobCreateTarget =
  | { readonly target_pr: PullRequestUrl; readonly target_branch?: never; readonly base_ref?: GitRef }
  | { readonly target_pr?: never; readonly target_branch?: BranchName; readonly base_ref: GitRef };

export type JobCreateParams = {
  readonly key?: IdempotencyKey;
  readonly title: string;
  readonly prompt: string;
  readonly repo: RepositoryUrl;
  readonly required_tags?: RequiredTags;
  readonly model?: string;
  readonly thinking_effort?: string;
  readonly priority?: number;
  readonly weight?: number;
  readonly idle_timeout?: number;
} & JobCreateTarget;

export interface JobCreateResult {
  readonly job_id: JobId;
}

export interface JobGetParams {
  readonly job_id: JobId;
}

export interface JobGetResult {
  readonly job: Job;
  readonly executions: readonly Execution[];
}

export interface JobListResult {
  readonly items: readonly Job[];
  readonly next: JobId | null;
}

export interface JobCancelParams {
  readonly job_id: JobId;
}

export interface JobCancelResult {
  readonly job_id: JobId;
  readonly status: JobStatus;
}

export interface JobDeleteParams {
  readonly job_id: JobId;
}

export interface QuestionListResult {
  readonly items: readonly OpenQuestion[];
  readonly next: CommentId | null;
}

export interface CommentListParams {
  readonly job_id: JobId;
  readonly after?: CommentId;
  readonly limit?: number;
}

export interface CommentListResult {
  readonly items: readonly Comment[];
  readonly next: CommentId | null;
}

export interface QuestionReplyParams {
  readonly key?: IdempotencyKey;
  readonly job_id: JobId;
  readonly text: string;
}

export interface QuestionReplyResult {
  readonly reply_id: CommentId;
  readonly job_id: JobId;
}

export interface ReplyResumeParams {
  readonly key?: IdempotencyKey;
  readonly reply_id: CommentId;
}

export interface ReplyResumeResult {
  readonly job_id: JobId;
}

export interface WorkerAddParams {
  readonly host: string;
}

export interface WorkerAddResult {
  readonly worker_id: WorkerId;
  readonly host: string;
  readonly token: string;
}

export interface WorkerListResult {
  readonly items: readonly WorkerSummary[];
  readonly next: WorkerId | null;
}

export interface PullRequest {
  readonly url: PullRequestUrl;
  readonly open: boolean;
  readonly draft: boolean;
  readonly branch: BranchName;
  readonly base: BranchName;
  readonly commit: CommitId;
  readonly body: string;
  readonly is_from_fork: boolean;
}

export interface ForgeFindPrParams {
  readonly repo: RepositoryUrl;
  readonly branch: BranchName;
}

export interface ForgeFindPrResult {
  readonly pr: PullRequest | null;
}

export interface ForgeReadPrParams {
  readonly url: PullRequestUrl;
}

export interface ForgeReadPrResult {
  readonly pr: PullRequest;
}

export interface ForgeCreatePrParams {
  readonly repo: RepositoryUrl;
  readonly branch: BranchName;
  readonly base: BranchName;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
}

export interface ForgeCreatePrResult {
  readonly pr: PullRequest;
}

export type ForgeUpdatePrParams =
  | { readonly url: PullRequestUrl; readonly body: string; readonly draft?: boolean }
  | { readonly url: PullRequestUrl; readonly body?: string; readonly draft: boolean };

export interface AgentReply {
  readonly question_id: string;
  readonly reply_id: CommentId;
  readonly text: string;
}

/** A start may carry a session id, which the schema admits; a resume must. */
export type AgentRunMode =
  | { readonly mode: "start"; readonly session_id?: string }
  | { readonly mode: "resume"; readonly session_id: string };

export type AgentRunRole =
  | { readonly role: "job"; readonly work_execution_id?: ExecutionId; readonly branch?: BranchName }
  | { readonly role: "publishing"; readonly work_execution_id: ExecutionId; readonly branch: BranchName };

export type AgentRunCommand = {
  readonly type: "run";
  readonly agent: string;
  readonly execution_id: ExecutionId;
  readonly workspace: string;
  readonly session_dir: string;
  readonly prompt: string;
  readonly model?: string;
  readonly thinking_effort?: string;
  readonly reply?: AgentReply;
} & AgentRunMode &
  AgentRunRole;

export interface AgentSteerCommand {
  readonly type: "steer";
  readonly message: string;
}

export interface AgentAbortCommand {
  readonly type: "abort";
}

export type AgentCommand = AgentRunCommand | AgentSteerCommand | AgentAbortCommand;

export type AgentEvent =
  | { readonly type: "status"; readonly status: "session_started"; readonly session_id: string }
  | {
      readonly type: "status";
      readonly status: "tool_running" | "tool_output";
      readonly call_id: string;
      readonly seconds?: number;
    }
  | { readonly type: "message"; readonly text: string }
  | { readonly type: "tool_call"; readonly call_id: string; readonly name: string; readonly input: ToolInput }
  | { readonly type: "tool_result"; readonly call_id: string; readonly output: string }
  | { readonly type: "usage"; readonly input_tokens: number; readonly output_tokens: number; readonly cost_usd?: number }
  | { readonly type: "question"; readonly question_id: string; readonly questions: readonly QuestionItem[] }
  | { readonly type: "result"; readonly outcome: "completed" | "aborted"; readonly summary: string }
  | { readonly type: "result"; readonly outcome: "error"; readonly error: string };
