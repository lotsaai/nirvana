import { t, type TSchema, type UnwrapSchema } from "elysia";
import type { AgentSessionId, CommentId, CommitId, ExecutionId, Id, JobId, LeaseId, QuestionId, WorkerId } from "./types.ts";

export type * from "./types.ts";

// Every value that crosses the API or is stored as JSON (docs/design/v0.md, 5.2 to 5.7), declared once.
// Clients take their types from the routes that use these models: `treaty<App>()`.

export const TERMINAL_STATUS = Object.freeze(["completed", "failed", "cancelled", "input_required"] as const);
export const JOB_STATUS = Object.freeze(["queued", "leased", "running", "publishing", "cancelling", ...TERMINAL_STATUS] as const);
/** The publication steps of a job execution, in order. */
export const PUBLICATION = Object.freeze(["publishing", "branch_pushed", "pr_created"] as const);
export const RELEASE_REASON = Object.freeze(["finished", "reassigned", "cancelled"] as const);
export const REFUSAL = Object.freeze([
  "stale_lease",
  "lease_expired",
  "not_connected",
  "bad_terminal",
  "no_such_execution",
  "bad_request",
] as const);

/** Text frames of the socket. Cloudflare answers a ping without running the control object. */
export const PING = "ping";
export const PONG = "pong";
export type Notification = "job_available" | "cancel";

/** An object that refuses unknown fields. Elysia closes only the outermost object of a schema by itself. */
const strict = <T extends { [name: string]: TSchema }>(properties: T) => t.Object(properties, { additionalProperties: false });

const UUID_V7 = "^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$";
const id = <T extends Id>() => t.Unsafe<T>(t.String({ pattern: UUID_V7, error: "must be a UUID v7" }));
const jobId = id<JobId>();
const executionId = id<ExecutionId>();
const leaseId = id<LeaseId>();
const workerId = id<WorkerId>();
const commentId = id<CommentId>();
const commitHash = t.Unsafe<CommitId>(t.String({ pattern: "^([0-9a-f]{40}|[0-9a-f]{64})$", error: "must be a full commit id" }));
const text = t.String({ minLength: 1 });
const agentSessionId = t.Unsafe<AgentSessionId>(t.String({ minLength: 1 }));
const questionId = t.Unsafe<QuestionId>(t.String({ minLength: 1 }));
const address = t.String({ format: "uri" });
const slots = t.Integer({ minimum: 1 });
const jobStatus = t.UnionEnum(JOB_STATUS);

const accepted = t.Optional(t.Array(text, { minItems: 1 }));
const requiredTags = strict({ os: accepted, arch: accepted, agents: accepted, type: accepted, gpu: accepted, role: accepted });
const tags = Object.freeze({
  os: text,
  arch: text,
  agents: t.Array(text, { minItems: 1 }),
  type: t.UnionEnum(["host", "sandbox", "cloudsandbox"]),
  gpu: t.Optional(text),
  /** `neutral` when absent. */
  role: t.Optional(t.UnionEnum(["heavy", "neutral", "light"])),
});
const workerTags = strict(tags);

const question = strict({
  /** Id of the question in the agent session. */
  id: questionId,
  text,
  /** Absent if there is no PR yet. */
  branch: t.Optional(text),
  /** The commit from which the work continues. */
  commit: commitHash,
  /** The job execution that asked. Its transcript holds the question. */
  execution_id: executionId,
});

const outcome = Object.freeze({
  job: jobId,
  summary: t.String(),
  usage: strict({
    input_tokens: t.Number({ minimum: 0 }),
    output_tokens: t.Number({ minimum: 0 }),
    cost_usd: t.Optional(t.Number({ minimum: 0 })),
  }),
});
/** The agent session that did the work. */
const worked = Object.freeze({ agent: text, agent_session_id: agentSessionId });
/** Both are null when the job execution started no agent session. */
const mayHaveWorked = Object.freeze({ agent: t.Nullable(text), agent_session_id: t.Nullable(agentSessionId) });
/** The result envelope: each reason allows only the fields that belong to it. */
const result = t.Union([
  strict({ ...outcome, ...worked, reason: t.Literal("completed"), pr: t.Optional(address), commit: t.Optional(commitHash) }),
  strict({ ...outcome, ...worked, reason: t.Literal("input_required"), pr: t.Optional(address), question }),
  strict({ ...outcome, ...mayHaveWorked, reason: t.Literal("failed") }),
  strict({ ...outcome, ...mayHaveWorked, reason: t.Literal("cancelled") }),
]);
const pushed = Object.freeze({ branch: text, commit: commitHash });
/** What a replacement needs to complete the publication of a lost worker. */
const recovery = strict({
  /** The job execution that did the work. Its checkpoint holds it. */
  execution_id: executionId,
  /** The last step that the control plane has recorded, with what is known of it. */
  publication: t.UnionEnum(PUBLICATION),
  branch: t.Optional(text),
  commit: t.Optional(commitHash),
  pr: t.Optional(address),
});
const workspace = strict({
  driver: text,
  path: text,
  branch: text,
  repoPath: text,
  baseSha: commitHash,
  baseRef: text,
});

const jobSpec = Object.freeze({
  id: jobId,
  title: t.String(),
  prompt: t.String(),
  repo: t.String(),
  base_ref: t.Nullable(t.String()),
  target_pr: t.Nullable(t.String()),
  target_branch: t.Nullable(t.String()),
  required_tags: requiredTags,
  priority: t.Integer(),
  weight: t.Integer(),
  /** Seconds. */
  idle_timeout: t.Integer(),
});
const job = strict({ ...jobSpec, key: t.Nullable(t.String()), reply_id: t.Nullable(commentId), status: jobStatus, created_at: t.Number() });
const resume = strict({
  reply: strict({ id: commentId, text }),
  question,
  agent: text,
  agent_session_id: agentSessionId,
  /** The job execution that asked. */
  execution_id: executionId,
});
const grant = strict({
  lease_id: leaseId,
  execution_id: executionId,
  expires_at: t.Number(),
  job: strict(jobSpec),
  resume: t.Optional(resume),
  publishing: t.Optional(recovery),
  /** The target PR is a draft that was opened for a question. It is marked ready when the job completes. */
  question_draft: t.Optional(t.Literal(true)),
});

const execution = strict({
  id: executionId,
  worker_id: workerId,
  agent: t.Nullable(t.String()),
  agent_session_id: t.Nullable(agentSessionId),
  last_activity_at: t.Number(),
  workspace: t.Nullable(workspace),
  publication: t.Nullable(t.UnionEnum(PUBLICATION)),
  branch: t.Nullable(t.String()),
  commit: t.Nullable(commitHash),
  pr: t.Nullable(t.String()),
  result: t.Nullable(result),
  created_at: t.Number(),
  lease: strict({
    id: leaseId,
    expires_at: t.Number(),
    released_at: t.Nullable(t.Number()),
    release_reason: t.Nullable(t.UnionEnum(RELEASE_REASON)),
  }),
});
const comment = Object.freeze({
  id: commentId,
  job_id: jobId,
  author: t.UnionEnum(["agent", "admin"]),
  text: t.String(),
  created_at: t.Number(),
});
const worker = strict({
  id: workerId,
  host: t.String(),
  active: t.Boolean(),
  version: t.Nullable(t.String()),
  tags: t.Nullable(workerTags),
  capacity: t.Nullable(t.Integer()),
  /** The jobs it holds leases on. */
  jobs: t.Array(jobId),
});

const key = t.Optional(text);
const newJob = Object.freeze({
  key,
  title: text,
  prompt: text,
  repo: text,
  required_tags: t.Optional(requiredTags),
  priority: t.Optional(t.Integer({ minimum: 0, maximum: 100 })),
  weight: t.Optional(slots),
  idle_timeout: t.Optional(t.Integer({ minimum: 1 })),
});
const created = Object.freeze({ id: jobId, created: t.Boolean() });

export const models = Object.freeze({
  // worker calls
  socketQuery: strict({ version: t.String(), tags: t.ObjectString(tags), capacity: slots }),
  leaseAcquire: strict({ tags: workerTags, capacity: slots, slots, execution_ids: t.Array(executionId) }),
  jobStarted: strict({ agent: text, agent_session_id: agentSessionId, workspace }),
  jobPublishing: strict({}),
  branchPushed: strict(pushed),
  jobPublished: strict({ ...pushed, pr: address }),
  jobFinished: result,
  acquired: strict({ lease_ttl: t.Number(), notify_interval: t.Number(), leases: t.Array(grant) }),
  renewed: strict({ expires_at: t.Number(), cancelling: t.Boolean() }),
  accepted: strict({ cancelling: t.Boolean() }),
  refused: strict({ refusal: t.UnionEnum(REFUSAL), detail: t.Optional(t.String()) }),

  // admin calls
  /** A job has a target branch or a target PR, never both. Only a target PR makes the base ref optional. */
  createJob: t.Union([
    strict({ ...newJob, base_ref: text, target_branch: t.Optional(text) }),
    strict({ ...newJob, base_ref: t.Optional(text), target_pr: address }),
  ]),
  jobQuery: strict({
    status: t.Optional(jobStatus),
    after: t.Optional(jobId),
    limit: t.Optional(t.Integer({ minimum: 1, maximum: 200 })),
  }),
  cancelJob: strict({ status: t.Literal("cancelled") }),
  replyCall: strict({ key, text }),
  resumeCall: strict({ key }),
  addWorker: strict({ host: text }),
  createdJob: strict(created),
  createdReply: strict({ ...created, reply_id: t.Optional(commentId) }),
  jobState: strict({ status: jobStatus }),
  jobDetail: strict({ job, executions: t.Array(execution) }),
  /** `next` is the id to continue after, or null at the end. */
  jobList: strict({ jobs: t.Array(job), next: t.Nullable(jobId) }),
  commentList: strict({ comments: t.Array(strict(comment)) }),
  questionList: strict({ questions: t.Array(strict({ ...comment, title: t.String() })) }),
  workerList: strict({ workers: t.Array(worker) }),
  addedWorker: strict({ id: workerId, token: t.String() }),
  /** The session files as JSONL, compressed with zstd. A line that names a file comes before its lines. */
  transcript: t.ArrayBuffer(),
  /** The archive as the worker has uploaded it. */
  checkpoint: t.ArrayBuffer(),
  /** `job_id` names the job that stands in the way. */
  error: strict({ error: t.String(), job_id: t.Optional(jobId) }),
} as const satisfies { [name: string]: TSchema });

export type Model = { [K in keyof typeof models]: UnwrapSchema<(typeof models)[K]> };

export type JobStatus = (typeof JOB_STATUS)[number];
export type Refusal = (typeof REFUSAL)[number];
export type Result = typeof result.static;
export type Workspace = typeof workspace.static;
export type RequiredTags = typeof requiredTags.static;
export type WorkerTags = typeof workerTags.static;
export type Grant = typeof grant.static;
export type Held = { execution_id: ExecutionId; lease_id: LeaseId };

export const executionParams = strict({ execution_id: executionId });
export const leaseParams = strict({ lease_id: leaseId });
/** Every call on a job execution names its lease. */
export const leaseHeader = t.Object({ "lease-id": leaseId });
/** The id in the path of an admin call. */
export const jobParams = strict({ id: jobId });
export const commentParams = strict({ id: commentId });

/** For an id that a user has typed. Null when it cannot be one. */
export const parseId = <T extends Id>(value: string): T | null => (new RegExp(UUID_V7, "u").test(value) ? (value as T) : null);
