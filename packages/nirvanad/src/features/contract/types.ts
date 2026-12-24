/** A string that has been validated as this kind of value. Two kinds are never interchangeable. */
export type Brand<Name extends string> = string & { readonly __brand: Name };

export type JobId = Brand<"JobId">;
export type ExecutionId = Brand<"ExecutionId">;
/** Also the lease token. */
export type LeaseId = Brand<"LeaseId">;
export type WorkerId = Brand<"WorkerId">;
export type CommentId = Brand<"CommentId">;
/** A full commit id. */
export type CommitId = Brand<"CommitId">;
/** From the harness: the id of an agent session, and of a question in it. */
export type AgentSessionId = Brand<"AgentSessionId">;
export type QuestionId = Brand<"QuestionId">;

/** The ids that the control plane creates. */
export type Id = JobId | ExecutionId | LeaseId | WorkerId | CommentId;
