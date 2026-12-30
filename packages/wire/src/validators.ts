import type { TLocalizedValidationError } from "typebox/error";
import { Format, IsDateTime } from "typebox/format";
import { Validator, type XSchema } from "typebox/schema";
import schema from "../../../docs/design/wire-v0.schema.json" with { type: "json" };
import type { DefName, Defs } from "./rpc-types.ts";
import type {
  AgentCommand,
  AgentEvent,
  BranchName,
  CheckpointResult,
  CommentId,
  CommitId,
  ExecutionId,
  GitRef,
  IdempotencyKey,
  JobId,
  LeaseId,
  PullRequestUrl,
  RepositoryUrl,
  SubscriptionId,
  Timestamp,
  ToolInput,
  WorkerId,
} from "./types.ts";

/** A peer, or a test, broke the wire contract. The message names the rule and the place, never the offending value. */
export class WireViolation extends Error {
  override readonly name = "WireViolation";
}

// The pattern of Timestamp admits 2026-02-30. The format does not.
Format.Set("date-time", IsDateTime);

/** A validator for a rule that can refer to the `$defs` of the schema. The caller says which type the rule describes. */
export const compile = <T>(rule: object): Validator<XSchema, T> => new Validator<XSchema, T>({}, { $defs: schema.$defs, ...rule });

export const refTo = (def: DefName): { readonly $ref: string } => ({ $ref: `#/$defs/${def}` });

const def = <K extends DefName>(name: K): Validator<XSchema, Defs[K]> => compile<Defs[K]>(refTo(name));

export const defs: { readonly [K in DefName]: Validator<XSchema, Defs[K]> } = {
  EmptyObject: def("EmptyObject"),
  BooleanValue: def("BooleanValue"),
  Uuid: def("Uuid"),
  UuidV7: def("UuidV7"),
  Timestamp: def("Timestamp"),
  CommitHash: def("CommitHash"),
  NonEmptyString: def("NonEmptyString"),
  SignedUrl: def("SignedUrl"),
  SimpleErrorReason: def("SimpleErrorReason"),
  SimpleErrorData: def("SimpleErrorData"),
  PrConflictErrorData: def("PrConflictErrorData"),
  ErrorData: def("ErrorData"),
  WorkerNotificationPayload: def("WorkerNotificationPayload"),
  WorkerType: def("WorkerType"),
  WorkerRole: def("WorkerRole"),
  WorkerTags: def("WorkerTags"),
  RequiredTags: def("RequiredTags"),
  JobStatus: def("JobStatus"),
  ResultReason: def("ResultReason"),
  ReleaseReason: def("ReleaseReason"),
  WorkspaceMeta: def("WorkspaceMeta"),
  Usage: def("Usage"),
  QuestionItem: def("QuestionItem"),
  QuestionInput: def("QuestionInput"),
  QuestionProjected: def("QuestionProjected"),
  WorkerResultInputWire: def("WorkerResultInputWire"),
  WorkerResultInputValid: def("WorkerResultInputValid"),
  ResultEnvelope: def("ResultEnvelope"),
  Job: def("Job"),
  Execution: def("Execution"),
  Comment: def("Comment"),
  OpenQuestion: def("OpenQuestion"),
  WorkerSummary: def("WorkerSummary"),
  ResumeGrant: def("ResumeGrant"),
  PublishingGrant: def("PublishingGrant"),
  LeaseGrant: def("LeaseGrant"),
  WorkerSubscribeParams: def("WorkerSubscribeParams"),
  WorkerUnsubscribeParams: def("WorkerUnsubscribeParams"),
  LeaseAcquireParams: def("LeaseAcquireParams"),
  LeaseAcquireResult: def("LeaseAcquireResult"),
  LeaseRenewParams: def("LeaseRenewParams"),
  LeaseRenewEntry: def("LeaseRenewEntry"),
  LeaseRenewResult: def("LeaseRenewResult"),
  JobStartedParams: def("JobStartedParams"),
  JobStartedResult: def("JobStartedResult"),
  JobPublishingParams: def("JobPublishingParams"),
  JobFinishedParams: def("JobFinishedParams"),
  CheckpointResult: def("CheckpointResult"),
  PageParams: def("PageParams"),
  JobCreateParams: def("JobCreateParams"),
  JobCreateResult: def("JobCreateResult"),
  JobGetParams: def("JobGetParams"),
  JobGetResult: def("JobGetResult"),
  JobListResult: def("JobListResult"),
  JobCancelParams: def("JobCancelParams"),
  JobCancelResult: def("JobCancelResult"),
  JobDeleteParams: def("JobDeleteParams"),
  QuestionListResult: def("QuestionListResult"),
  CommentListParams: def("CommentListParams"),
  CommentListResult: def("CommentListResult"),
  QuestionReplyParams: def("QuestionReplyParams"),
  QuestionReplyResult: def("QuestionReplyResult"),
  ReplyResumeParams: def("ReplyResumeParams"),
  ReplyResumeResult: def("ReplyResumeResult"),
  WorkerAddParams: def("WorkerAddParams"),
  WorkerAddResult: def("WorkerAddResult"),
  WorkerListResult: def("WorkerListResult"),
  PullRequest: def("PullRequest"),
  ForgeFindPrParams: def("ForgeFindPrParams"),
  ForgeFindPrResult: def("ForgeFindPrResult"),
  ForgeReadPrParams: def("ForgeReadPrParams"),
  ForgeReadPrResult: def("ForgeReadPrResult"),
  ForgeCreatePrParams: def("ForgeCreatePrParams"),
  ForgeCreatePrResult: def("ForgeCreatePrResult"),
  ForgeUpdatePrParams: def("ForgeUpdatePrParams"),
  AgentReply: def("AgentReply"),
  AgentCommand: def("AgentCommand"),
  AgentEvent: def("AgentEvent"),
};

const isDefName = (name: string): name is DefName => Object.hasOwn(defs, name);

export function requireDefName(name: string): DefName {
  if (isDefName(name)) return name;
  throw new WireViolation(`unknown schema definition: ${name}`);
}

export const DEF_NAMES: readonly DefName[] = Object.keys(defs).filter(isDefName);

/** Where a value breaks a rule, and how. */
export const explain = (errors: readonly TLocalizedValidationError[]): string =>
  errors.map(({ instancePath, message }) => `${instancePath || "/"} ${message}`).join("; ");

/** Reads JSON that has to satisfy a rule. `what` names the rule in the error. */
export function parseAs<T>(what: string, validator: Validator<XSchema, T>, json: string): T {
  try {
    const value = JSON.parse(json);
    if (validator.Check(value)) return value;
    throw new WireViolation(`${what}: ${explain(validator.Errors(value)[1])}`);
  } catch (error) {
    if (error instanceof SyntaxError) throw new WireViolation(`${what}: not JSON`);
    throw error;
  }
}

export const parseDef = <K extends DefName>(name: K, json: string): Defs[K] => parseAs(name, defs[name], json);

export function encodeDef<K extends DefName>(name: K, value: Defs[K]): string {
  const validator = defs[name];
  if (!validator.Check(value)) throw new WireViolation(`${name}: ${explain(validator.Errors(value)[1])}`);
  return JSON.stringify(value);
}

export const parseAgentCommand = (line: string): AgentCommand => parseDef("AgentCommand", line);
export const parseAgentEvent = (line: string): AgentEvent => parseDef("AgentEvent", line);
export const parseCheckpointResult = (json: string): CheckpointResult => parseDef("CheckpointResult", json);

type StringDef = "Uuid" | "UuidV7" | "Timestamp" | "CommitHash" | "NonEmptyString";

const constructor =
  <T extends string>(what: string, name: StringDef) =>
  (value: string): T => {
    const validator = defs[name];
    if (!validator.Check(value)) throw new WireViolation(`${what}: ${explain(validator.Errors(value)[1])}`);
    return value as T;
  };

export const jobId = constructor<JobId>("jobId", "UuidV7");
export const executionId = constructor<ExecutionId>("executionId", "UuidV7");
export const leaseId = constructor<LeaseId>("leaseId", "UuidV7");
export const workerId = constructor<WorkerId>("workerId", "UuidV7");
export const commentId = constructor<CommentId>("commentId", "UuidV7");
export const subscriptionId = constructor<SubscriptionId>("subscriptionId", "NonEmptyString");
export const idempotencyKey = constructor<IdempotencyKey>("idempotencyKey", "Uuid");
export const branchName = constructor<BranchName>("branchName", "NonEmptyString");
export const commitId = constructor<CommitId>("commitId", "CommitHash");
export const pullRequestUrl = constructor<PullRequestUrl>("pullRequestUrl", "NonEmptyString");
export const repositoryUrl = constructor<RepositoryUrl>("repositoryUrl", "NonEmptyString");
export const gitRef = constructor<GitRef>("gitRef", "NonEmptyString");
export const timestamp = constructor<Timestamp>("timestamp", "Timestamp");

const toolInputRule = compile<ToolInput>({ type: "object" });

export const toolInput = (json: string): ToolInput => parseAs("toolInput", toolInputRule, json);
export const toolInputJson = (input: ToolInput): string => JSON.stringify(input);
