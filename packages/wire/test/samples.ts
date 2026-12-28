import {
  branchName,
  commentId,
  commitId,
  type CompletedEnvelope,
  type DefName,
  type Defs,
  type EndedEnvelope,
  encodeDef,
  executionId,
  type Execution,
  gitRef,
  idempotencyKey,
  type InputRequiredEnvelope,
  type JobStatus,
  type JobWith,
  jobId,
  leaseId,
  type MethodName,
  type NewWorkGrant,
  type Params,
  type PublishingTakeoverGrant,
  type PullRequest,
  pullRequestUrl,
  type ReplyContinuationGrant,
  repositoryUrl,
  type Result,
  type SignedUrl,
  subscriptionId,
  timestamp,
  toolInput,
  type Usage,
  workerId,
  type WorkerTags,
  type WorkspaceMeta,
} from "../src/index.ts";

export const job = jobId("01950000-0000-7000-8000-000000000001");
export const worker = workerId("01950000-0000-7000-8000-000000000011");
export const lease = leaseId("01950000-0000-7000-8000-000000000021");
export const otherLease = leaseId("01950000-0000-7000-8000-000000000022");
export const execution = executionId("01950000-0000-7000-8000-000000000031");
export const question = commentId("01950000-0000-7000-8000-000000000041");
export const reply = commentId("01950000-0000-7000-8000-000000000042");
export const subscription = subscriptionId("01950000-0000-7000-8000-000000000099");
export const key = idempotencyKey("4f9c1f0e-8d1c-4c43-9a67-0d3c5a9b7e21");
export const branch = branchName("nirvana/work");
export const commit = commitId("0123456789abcdef0123456789abcdef01234567");
const sha256Commit = commitId("0123456789abcdef".repeat(4));
export const pr = pullRequestUrl("https://forge.example/acme/app/pulls/7");
export const repo = repositoryUrl("https://forge.example/acme/app.git");
export const baseRef = gitRef("main");
export const at = timestamp("2026-12-27T11:30:00.000Z");

export const signed: SignedUrl = { url: "https://storage.example/checkpoints/1?signature=x", expires_at: at };
export const usage: Usage = { input_tokens: 0, output_tokens: 12, cost_usd: 0.25 };
export const tags: WorkerTags = { os: "linux", arch: "x64", agents: ["claude", "pi"], type: "host" };
export const workspace: WorkspaceMeta = {
  driver: "jj",
  path: "/work/1",
  branch,
  repoPath: "/mirrors/app.git",
  baseSha: commit,
  baseRef,
};

type Untargeted<Status extends JobStatus, ReplyId extends typeof reply | null> = Omit<
  JobWith<Status, ReplyId>,
  "target_pr" | "target_branch" | "base_ref"
>;
/** A job without what it works on. */
const jobFields = <Status extends JobStatus, ReplyId extends typeof reply | null>(
  status: Status,
  replyId: ReplyId,
): Untargeted<Status, ReplyId> => ({
  id: job,
  title: "",
  prompt: "Fix the build",
  repo,
  required_tags: {},
  model: null,
  thinking_effort: null,
  priority: 50,
  weight: 1,
  idle_timeout: 3600,
  reply_id: replyId,
  status,
  created_at: at,
});
const onBase = { target_pr: null, target_branch: null, base_ref: baseRef } as const;

export const queuedJob: JobWith<"queued", null> = { ...jobFields("queued", null), ...onBase };
export const leasedJob: JobWith<"leased", null> = { ...jobFields("leased", null), ...onBase };
export const continuedJob: JobWith<"leased", typeof reply> = {
  ...jobFields("leased", reply),
  target_pr: pr,
  target_branch: null,
  base_ref: null,
};
export const publishingJob: JobWith<"publishing", null> = { ...jobFields("publishing", null), ...onBase };

const projected = { id: "q-1", text: "Which one?", commit, execution_id: execution } as const;
const grant = { lease_id: lease, execution_id: execution, expires_at: at, checkpoint_upload: signed } as const;
export const resume = {
  execution_id: execution,
  agent_session_id: "session-1",
  question: projected,
  reply: { id: reply, text: "The first" },
  checkpoint_download: signed,
} as const;
export const publishing = { work_execution_id: execution, branch, checkpoint_download: signed } as const;

export const newWork: NewWorkGrant = { ...grant, job: leasedJob };
export const continuation: ReplyContinuationGrant = { ...grant, job: continuedJob, resume };
export const takeover: PublishingTakeoverGrant = { ...grant, job: publishingJob, publishing };

const completed: CompletedEnvelope = {
  agent: "claude",
  job,
  reason: "completed",
  summary: "Done",
  usage,
  agent_session_id: "session-1",
};
const inputRequired: InputRequiredEnvelope = {
  agent: "claude",
  job,
  reason: "input_required",
  summary: "Which one?",
  usage,
  agent_session_id: "session-1",
  question: projected,
};
const ended: EndedEnvelope = { agent: null, job, reason: "failed", summary: "", usage, agent_session_id: null };

const claimed: Execution = {
  id: execution,
  job_id: job,
  worker_id: worker,
  lease_id: lease,
  agent: null,
  agent_session_id: null,
  last_activity_at: at,
  workspace: null,
  publishing_at: null,
  branch: null,
  commit: null,
  pr: null,
  result: null,
  created_at: at,
};
const settled: Execution = {
  ...claimed,
  agent: "claude",
  agent_session_id: "session-1",
  workspace,
  publishing_at: at,
  branch,
  commit,
  pr,
  result: { ...completed, pr, commit },
};
export const pullRequest: PullRequest = {
  url: pr,
  open: true,
  draft: false,
  branch,
  base: branchName("main"),
  commit,
  body: "",
  is_from_fork: false,
};

const creation = { title: "", prompt: "Fix the build", repo } as const;
const report = { key, execution_id: execution, lease_id: lease } as const;
const run = {
  type: "run",
  agent: "claude",
  execution_id: execution,
  workspace: "/work/1",
  session_dir: "/sessions/1",
  prompt: "",
} as const;
const work = { work_execution_id: execution, branch } as const;
const ask = { id: "q-1", text: "Which one?" } as const;

/** At least one value for each def, and one for each branch and enum member that it has. */
export const valid: { readonly [K in DefName]: readonly [Defs[K], ...Defs[K][]] } = {
  EmptyObject: [{}],
  BooleanValue: [true, false],
  Uuid: [key, job],
  UuidV7: [job],
  Timestamp: [at, timestamp("2028-02-29T23:59:59.999Z")],
  CommitHash: [commit, sha256Commit],
  NonEmptyString: [" "],
  SignedUrl: [signed],
  SimpleErrorReason: [
    "bad_request",
    "unknown_method",
    "transient_error",
    "unauthorized",
    "stale_lease",
    "lease_expired",
    "not_connected",
    "bad_terminal",
    "no_such_execution",
    "not_found",
    "already_answered",
    "not_resumable",
    "cannot_delete_claimed",
    "already_open",
    "closed",
  ],
  SimpleErrorData: [{ reason: "closed" }],
  PrConflictErrorData: [{ reason: "pr_conflict", conflict_job_id: job }],
  ErrorData: [{ reason: "bad_request" }, { reason: "pr_conflict", conflict_job_id: job }],
  WorkerNotificationPayload: [{ type: "job_available" }, { type: "cancel" }],
  WorkerType: ["host", "sandbox", "cloudsandbox"],
  WorkerRole: ["heavy", "neutral", "light"],
  WorkerTags: [tags, { ...tags, gpu: "h100", role: "heavy" }],
  RequiredTags: [{}, { os: ["linux", "darwin"], arch: ["x64"], agents: ["pi"], type: ["host", "sandbox"], gpu: ["h100"], role: ["light"] }],
  JobStatus: ["queued", "leased", "running", "publishing", "cancelling", "completed", "failed", "cancelled", "input_required"],
  ResultReason: ["completed", "failed", "cancelled", "input_required"],
  ReleaseReason: ["finished", "reassigned", "cancelled"],
  WorkspaceMeta: [workspace, { ...workspace, driver: "worktree" }],
  Usage: [usage, { input_tokens: 1, output_tokens: 0 }],
  QuestionItem: [{ text: "Which one?" }, { text: "Which one?", options: ["The first"] }],
  QuestionInput: [ask],
  QuestionProjected: [projected, { ...projected, branch }],
  WorkerResultInputWire: [
    { reason: "completed", summary: "", usage },
    { reason: "failed", summary: "", usage, commit, pr, agent: "pi", question: ask },
  ],
  WorkerResultInputValid: [
    { reason: "completed", summary: "", usage },
    { reason: "completed", summary: "", usage, pr },
    { reason: "completed", summary: "", usage, commit, pr },
    { reason: "input_required", summary: "", usage, question: ask },
    { reason: "input_required", summary: "", usage, question: ask, pr },
    { reason: "input_required", summary: "", usage, question: ask, commit, pr },
    { reason: "failed", summary: "", usage },
    { reason: "failed", summary: "", usage, agent: "pi" },
    { reason: "cancelled", summary: "", usage },
    { reason: "cancelled", summary: "", usage, agent: "pi" },
  ],
  ResultEnvelope: [
    completed,
    { ...completed, pr },
    { ...completed, pr, commit },
    inputRequired,
    { ...inputRequired, pr },
    ended,
    { ...ended, reason: "cancelled", agent: "claude", agent_session_id: "session-1" },
  ],
  Job: [
    queuedJob,
    leasedJob,
    publishingJob,
    continuedJob,
    { ...continuedJob, base_ref: baseRef },
    { ...queuedJob, target_branch: branch, model: "opus", thinking_effort: "high", priority: 0 },
    { ...queuedJob, status: "input_required", priority: 100 },
  ],
  Execution: [claimed, settled, { ...settled, result: inputRequired }, { ...claimed, result: ended }],
  Comment: [
    { id: question, job_id: job, author: "agent", text: "", created_at: at },
    { id: reply, job_id: job, author: "admin", text: "The first", created_at: at },
  ],
  OpenQuestion: [{ comment_id: question, job_id: job, question_id: "q-1", text: "", created_at: at }],
  WorkerSummary: [
    { id: worker, host: "box", active: false, version: null, tags: null, capacity: null, jobs: [] },
    { id: worker, host: "box", active: true, version: "1", tags, capacity: 5, jobs: [job] },
  ],
  ResumeGrant: [resume],
  PublishingGrant: [publishing],
  LeaseGrant: [
    newWork,
    continuation,
    takeover,
    // The takeover of a continuation has a reply and still no resume.
    { ...takeover, job: { ...publishingJob, reply_id: reply } },
  ],
  WorkerSubscribeParams: [{ version: "1", capacity: 1, tags }],
  WorkerUnsubscribeParams: [{ subscription }],
  LeaseAcquireParams: [
    { tags, capacity: 5, slots: 1, execution_ids: [] },
    { tags, capacity: 5, slots: 4, execution_ids: [execution] },
  ],
  LeaseAcquireResult: [
    { lease_ttl: 30, notify_interval: 5, leases: [] },
    { lease_ttl: 30, notify_interval: 5, leases: [newWork, continuation, takeover] },
  ],
  LeaseRenewParams: [{ lease_ids: [lease] }, { lease_ids: [lease, otherLease] }],
  LeaseRenewEntry: [
    { lease_id: lease, status: "active", expires_at: at, checkpoint_upload: signed },
    { lease_id: lease, status: "cancelling", expires_at: at, checkpoint_upload: signed, checkpoint_download: signed },
    { lease_id: lease, status: "stale" },
  ],
  LeaseRenewResult: [
    {
      leases: [
        { lease_id: lease, status: "active", expires_at: at, checkpoint_upload: signed },
        { lease_id: otherLease, status: "stale" },
      ],
    },
  ],
  JobStartedParams: [{ ...report, agent: "claude", agent_session_id: "session-1", workspace }],
  JobStartedResult: [{ status: "ok" }, { status: "cancelling" }],
  JobPublishingParams: [report],
  JobFinishedParams: [
    { ...report, result: { reason: "completed", summary: "", usage, commit, pr } },
    // Check 1 admits what Check 7 refuses.
    { ...report, result: { reason: "completed", summary: "", usage, commit } },
  ],
  CheckpointResult: [
    { agent: "claude", agent_session_id: "session-1", end: { kind: "completed", summary: "", usage } },
    { agent: "claude", agent_session_id: "session-1", end: { kind: "question", id: "q-1", text: "Which one?", usage } },
    { agent: "claude", agent_session_id: "session-1", end: { kind: "failed", summary: "", usage } },
  ],
  PageParams: [{}, { after: job, limit: 1 }],
  JobCreateParams: [
    { ...creation, base_ref: baseRef },
    { ...creation, base_ref: baseRef, target_branch: branch },
    { ...creation, target_pr: pr },
    {
      ...creation,
      key,
      target_pr: pr,
      base_ref: baseRef,
      required_tags: { os: ["linux"] },
      model: "opus",
      thinking_effort: "high",
      priority: 100,
      weight: 2,
      idle_timeout: 1,
    },
  ],
  JobCreateResult: [{ job_id: job }],
  JobGetParams: [{ job_id: job }],
  JobGetResult: [
    { job: queuedJob, executions: [] },
    { job: queuedJob, executions: [claimed, settled] },
  ],
  JobListResult: [
    { items: [], next: null },
    { items: [queuedJob], next: job },
  ],
  JobCancelParams: [{ job_id: job }],
  JobCancelResult: [{ job_id: job, status: "cancelling" }],
  JobDeleteParams: [{ job_id: job }],
  QuestionListResult: [
    { items: [], next: null },
    { items: [{ comment_id: question, job_id: job, question_id: "q-1", text: "Which one?", created_at: at }], next: question },
  ],
  CommentListParams: [{ job_id: job }, { job_id: job, after: question, limit: 50 }],
  CommentListResult: [
    { items: [], next: null },
    { items: [{ id: reply, job_id: job, author: "admin", text: "The first", created_at: at }], next: reply },
  ],
  QuestionReplyParams: [
    { job_id: job, text: "The first" },
    { key, job_id: job, text: "The first" },
  ],
  QuestionReplyResult: [{ reply_id: reply, job_id: job }],
  ReplyResumeParams: [{ reply_id: reply }, { key, reply_id: reply }],
  ReplyResumeResult: [{ job_id: job }],
  WorkerAddParams: [{ host: "box" }],
  WorkerAddResult: [{ worker_id: worker, host: "box", token: "example" }],
  WorkerListResult: [
    { items: [], next: null },
    { items: [{ id: worker, host: "box", active: true, version: "1", tags, capacity: 5, jobs: [job] }], next: worker },
  ],
  PullRequest: [pullRequest],
  ForgeFindPrParams: [{ repo, branch }],
  ForgeFindPrResult: [{ pr: null }, { pr: pullRequest }],
  ForgeReadPrParams: [{ url: pr }],
  ForgeReadPrResult: [{ pr: pullRequest }],
  ForgeCreatePrParams: [{ repo, branch, base: branchName("main"), title: "", body: "", draft: true }],
  ForgeCreatePrResult: [{ pr: pullRequest }],
  ForgeUpdatePrParams: [
    { url: pr, body: "" },
    { url: pr, draft: false },
    { url: pr, body: "Done", draft: true },
  ],
  AgentReply: [{ question_id: "q-1", reply_id: reply, text: "The first" }],
  AgentCommand: [
    { ...run, mode: "start", role: "job" },
    { ...run, mode: "start", role: "job", model: "opus", thinking_effort: "high" },
    { ...run, mode: "start", role: "publishing", ...work },
    {
      ...run,
      mode: "resume",
      role: "job",
      session_id: "session-1",
      reply: { question_id: "q-1", reply_id: reply, text: "The first" },
    },
    { ...run, mode: "resume", role: "publishing", session_id: "session-1", ...work },
    { type: "steer", message: "Go on" },
    { type: "abort" },
  ],
  AgentEvent: [
    { type: "status", status: "session_started", session_id: "session-1" },
    { type: "status", status: "tool_running", call_id: "c-1" },
    { type: "status", status: "tool_output", call_id: "c-1", seconds: 0.5 },
    { type: "message", text: "" },
    { type: "tool_call", call_id: "c-1", name: "edit", input: toolInput('{"path":"a","lines":[1,null]}') },
    { type: "tool_result", call_id: "c-1", output: "" },
    { type: "usage", input_tokens: 1, output_tokens: 2, cost_usd: 0 },
    { type: "question", question_id: "q-1", questions: [{ text: "Which one?", options: ["The first"] }] },
    { type: "result", outcome: "completed", summary: "" },
    { type: "result", outcome: "aborted", summary: "" },
    { type: "result", outcome: "error", error: "Out of credits" },
  ],
};

/** The first valid value of a def with the members of `patch` in place of its own. */
export const patched = <K extends DefName>(name: K, patch: string, value: Defs[K] = valid[name][0]): string =>
  JSON.stringify({ ...JSON.parse(encodeDef(name, value)), ...JSON.parse(patch) });

export function without<K extends DefName>(name: K, member: string, value: Defs[K] = valid[name][0]): string {
  const { [member]: _, ...rest } = JSON.parse(encodeDef(name, value));
  return JSON.stringify(rest);
}

export const calls: { readonly [M in MethodName]: { readonly params: Params<M>; readonly result: Result<M> } } = {
  worker_subscribe: { params: { version: "1", capacity: 5, tags }, result: subscription },
  worker_unsubscribe: { params: { subscription }, result: false },
  lease_acquire: {
    params: { tags, capacity: 5, slots: 3, execution_ids: [execution] },
    result: { lease_ttl: 30, notify_interval: 5, leases: [newWork, continuation, takeover] },
  },
  lease_renew: { params: { lease_ids: [lease] }, result: { leases: [{ lease_id: lease, status: "stale" }] } },
  job_started: {
    params: { ...report, agent: "claude", agent_session_id: "session-1", workspace },
    result: { status: "ok" },
  },
  job_publishing: { params: report, result: {} },
  job_finished: { params: { ...report, result: { reason: "completed", summary: "Done", usage } }, result: {} },
  job_create: { params: { ...creation, base_ref: baseRef }, result: { job_id: job } },
  job_get: { params: { job_id: job }, result: { job: queuedJob, executions: [settled] } },
  job_list: { params: { after: job, limit: 1 }, result: { items: [queuedJob], next: job } },
  job_cancel: { params: { job_id: job }, result: { job_id: job, status: "cancelled" } },
  job_delete: { params: { job_id: job }, result: {} },
  question_list: { params: { after: question }, result: { items: [], next: question } },
  comment_list: { params: { job_id: job }, result: { items: [], next: null } },
  question_reply: { params: { job_id: job, text: "The first" }, result: { reply_id: reply, job_id: job } },
  reply_resume: { params: { reply_id: reply }, result: { job_id: job } },
  worker_add: { params: { host: "box" }, result: { worker_id: worker, host: "box", token: "example" } },
  worker_list: { params: { after: worker }, result: { items: [], next: null } },
  forge_find_pr: { params: { repo, branch }, result: { pr: null } },
  forge_read_pr: { params: { url: pr }, result: { pr: pullRequest } },
  forge_create_pr: {
    params: { repo, branch, base: branchName("main"), title: "Fix", body: "", draft: false },
    result: { pr: pullRequest },
  },
  forge_update_pr: { params: { url: pr, draft: false }, result: { pr: pullRequest } },
};
