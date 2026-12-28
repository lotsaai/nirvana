import type * as T from "./types.ts";

/** `x-methods` of the schema. */
export interface WorkerMethods {
  readonly worker_subscribe: { readonly params: T.WorkerSubscribeParams; readonly result: T.SubscriptionId };
  readonly worker_unsubscribe: { readonly params: T.WorkerUnsubscribeParams; readonly result: boolean };
  readonly lease_acquire: { readonly params: T.LeaseAcquireParams; readonly result: T.LeaseAcquireResult };
  readonly lease_renew: { readonly params: T.LeaseRenewParams; readonly result: T.LeaseRenewResult };
  readonly job_started: { readonly params: T.JobStartedParams; readonly result: T.JobStartedResult };
  readonly job_publishing: { readonly params: T.JobPublishingParams; readonly result: T.EmptyObject };
  readonly job_finished: { readonly params: T.JobFinishedParams; readonly result: T.EmptyObject };
}

export interface AdminMethods {
  readonly job_create: { readonly params: T.JobCreateParams; readonly result: T.JobCreateResult };
  readonly job_get: { readonly params: T.JobGetParams; readonly result: T.JobGetResult };
  readonly job_list: { readonly params: T.PageParams<T.JobId>; readonly result: T.JobListResult };
  readonly job_cancel: { readonly params: T.JobCancelParams; readonly result: T.JobCancelResult };
  readonly job_delete: { readonly params: T.JobDeleteParams; readonly result: T.EmptyObject };
  readonly question_list: { readonly params: T.PageParams<T.CommentId>; readonly result: T.QuestionListResult };
  readonly comment_list: { readonly params: T.CommentListParams; readonly result: T.CommentListResult };
  readonly question_reply: { readonly params: T.QuestionReplyParams; readonly result: T.QuestionReplyResult };
  readonly reply_resume: { readonly params: T.ReplyResumeParams; readonly result: T.ReplyResumeResult };
  readonly worker_add: { readonly params: T.WorkerAddParams; readonly result: T.WorkerAddResult };
  readonly worker_list: { readonly params: T.PageParams<T.WorkerId>; readonly result: T.WorkerListResult };
}

export interface ForgeMethods {
  readonly forge_find_pr: { readonly params: T.ForgeFindPrParams; readonly result: T.ForgeFindPrResult };
  readonly forge_read_pr: { readonly params: T.ForgeReadPrParams; readonly result: T.ForgeReadPrResult };
  readonly forge_create_pr: { readonly params: T.ForgeCreatePrParams; readonly result: T.ForgeCreatePrResult };
  readonly forge_update_pr: { readonly params: T.ForgeUpdatePrParams; readonly result: T.ForgeReadPrResult };
}

export interface Methods extends WorkerMethods, AdminMethods, ForgeMethods {}

export type MethodName = keyof Methods;
export type WorkerMethod = keyof WorkerMethods;
export type AdminMethod = keyof AdminMethods;
export type ForgeMethod = keyof ForgeMethods;
export type Params<M extends MethodName> = Methods[M]["params"];
export type Result<M extends MethodName> = Methods[M]["result"];

/** `x-errors` of the schema: the `error.data` of each code. */
export interface ErrorCatalog {
  readonly [-32700]: { readonly reason: "bad_request" };
  readonly [-32600]: { readonly reason: "bad_request" };
  readonly [-32601]: { readonly reason: "unknown_method" };
  readonly [-32602]: { readonly reason: "bad_request" };
  readonly [-32603]: { readonly reason: "transient_error" };
  readonly [-32000]: { readonly reason: "unauthorized" };
  readonly [-32001]: { readonly reason: "stale_lease" };
  readonly [-32002]: { readonly reason: "lease_expired" };
  readonly [-32003]: { readonly reason: "not_connected" };
  readonly [-32004]: { readonly reason: "bad_terminal" };
  readonly [-32005]: { readonly reason: "no_such_execution" };
  readonly [-32006]: { readonly reason: "not_found" };
  readonly [-32008]: T.PrConflictErrorData;
  readonly [-32009]: { readonly reason: "already_answered" };
  readonly [-32010]: { readonly reason: "not_resumable" };
  readonly [-32011]: { readonly reason: "cannot_delete_claimed" };
  readonly [-32020]: { readonly reason: "already_open" };
  readonly [-32021]: { readonly reason: "closed" };
}

export type ErrorCode = keyof ErrorCatalog;

/** The `error` of a response, whose code determines its data. */
export type Refusal<C extends ErrorCode = ErrorCode> = {
  [K in C]: { readonly code: K; readonly message: string; readonly data: ErrorCatalog[K] };
}[C];

/** The reasons that a forge call can be refused with (docs/design/wire-v0.md, 8.2). */
export interface ForgeRefusals {
  readonly forge_find_pr: "transient_error";
  readonly forge_read_pr: "not_found" | "transient_error";
  readonly forge_create_pr: "already_open" | "transient_error";
  readonly forge_update_pr: "not_found" | "closed" | "transient_error";
}

export type ForgeRefusal<M extends ForgeMethod> = ForgeRefusals[M];

/** A refusal that a test injects. The method determines which reasons exist. */
export type ForgeFault = {
  [M in ForgeMethod]: { readonly method: M; readonly reason: ForgeRefusal<M> };
}[ForgeMethod];

/** A non-empty string or a safe integer. */
export type RequestId = string | number;

/** What the sender knows of a request: whether it is one at all, and the id that it could be answered with. */
export type SentRequest = (
  | { readonly kind: "well_formed"; readonly id: RequestId }
  | { readonly kind: "malformed"; readonly id: RequestId | null }
) & {
  /** Set when it exceeds MAX_REQUEST_BYTES, so that it may be refused before it was read. */
  readonly isOversized?: boolean;
};

export type Transport = "http" | "websocket";

export type WireResponse<M extends MethodName> =
  | { readonly kind: "result"; readonly id: RequestId; readonly result: Result<M> }
  | { readonly kind: "refusal"; readonly id: RequestId | null; readonly refusal: Refusal };

export interface WorkerNotification {
  readonly subscription: T.SubscriptionId;
  readonly result: T.WorkerNotificationPayload;
}

/** `$defs` of the schema. */
export interface Defs {
  readonly EmptyObject: T.EmptyObject;
  readonly BooleanValue: boolean;
  readonly Uuid: string;
  readonly UuidV7: string;
  readonly Timestamp: T.Timestamp;
  readonly CommitHash: T.CommitId;
  readonly NonEmptyString: string;
  readonly SignedUrl: T.SignedUrl;
  readonly SimpleErrorReason: T.SimpleErrorReason;
  readonly SimpleErrorData: T.SimpleErrorData;
  readonly PrConflictErrorData: T.PrConflictErrorData;
  readonly ErrorData: T.ErrorData;
  readonly WorkerNotificationPayload: T.WorkerNotificationPayload;
  readonly WorkerType: T.WorkerType;
  readonly WorkerRole: T.WorkerRole;
  readonly WorkerTags: T.WorkerTags;
  readonly RequiredTags: T.RequiredTags;
  readonly JobStatus: T.JobStatus;
  readonly ResultReason: T.ResultReason;
  readonly ReleaseReason: T.ReleaseReason;
  readonly WorkspaceMeta: T.WorkspaceMeta;
  readonly Usage: T.Usage;
  readonly QuestionItem: T.QuestionItem;
  readonly QuestionInput: T.QuestionInput;
  readonly QuestionProjected: T.QuestionProjected;
  readonly WorkerResultInputWire: T.WorkerResultInputWire;
  readonly WorkerResultInputValid: T.WorkerResultInputValid;
  readonly ResultEnvelope: T.ResultEnvelope;
  readonly Job: T.Job;
  readonly Execution: T.Execution;
  readonly Comment: T.Comment;
  readonly OpenQuestion: T.OpenQuestion;
  readonly WorkerSummary: T.WorkerSummary;
  readonly ResumeGrant: T.ResumeGrant;
  readonly PublishingGrant: T.PublishingGrant;
  readonly LeaseGrant: T.LeaseGrant;
  readonly WorkerSubscribeParams: T.WorkerSubscribeParams;
  readonly WorkerUnsubscribeParams: T.WorkerUnsubscribeParams;
  readonly LeaseAcquireParams: T.LeaseAcquireParams;
  readonly LeaseAcquireResult: T.LeaseAcquireResult;
  readonly LeaseRenewParams: T.LeaseRenewParams;
  readonly LeaseRenewEntry: T.LeaseRenewEntry;
  readonly LeaseRenewResult: T.LeaseRenewResult;
  readonly JobStartedParams: T.JobStartedParams;
  readonly JobStartedResult: T.JobStartedResult;
  readonly JobPublishingParams: T.JobPublishingParams;
  readonly JobFinishedParams: T.JobFinishedParams;
  readonly CheckpointResult: T.CheckpointResult;
  readonly PageParams: T.PageParams;
  readonly JobCreateParams: T.JobCreateParams;
  readonly JobCreateResult: T.JobCreateResult;
  readonly JobGetParams: T.JobGetParams;
  readonly JobGetResult: T.JobGetResult;
  readonly JobListResult: T.JobListResult;
  readonly JobCancelParams: T.JobCancelParams;
  readonly JobCancelResult: T.JobCancelResult;
  readonly JobDeleteParams: T.JobDeleteParams;
  readonly QuestionListResult: T.QuestionListResult;
  readonly CommentListParams: T.CommentListParams;
  readonly CommentListResult: T.CommentListResult;
  readonly QuestionReplyParams: T.QuestionReplyParams;
  readonly QuestionReplyResult: T.QuestionReplyResult;
  readonly ReplyResumeParams: T.ReplyResumeParams;
  readonly ReplyResumeResult: T.ReplyResumeResult;
  readonly WorkerAddParams: T.WorkerAddParams;
  readonly WorkerAddResult: T.WorkerAddResult;
  readonly WorkerListResult: T.WorkerListResult;
  readonly PullRequest: T.PullRequest;
  readonly ForgeFindPrParams: T.ForgeFindPrParams;
  readonly ForgeFindPrResult: T.ForgeFindPrResult;
  readonly ForgeReadPrParams: T.ForgeReadPrParams;
  readonly ForgeReadPrResult: T.ForgeReadPrResult;
  readonly ForgeCreatePrParams: T.ForgeCreatePrParams;
  readonly ForgeCreatePrResult: T.ForgeCreatePrResult;
  readonly ForgeUpdatePrParams: T.ForgeUpdatePrParams;
  readonly AgentReply: T.AgentReply;
  readonly AgentCommand: T.AgentCommand;
  readonly AgentEvent: T.AgentEvent;
}

export type DefName = keyof Defs;
