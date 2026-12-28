import { describe, expect, test } from "bun:test";
import schema from "../../../docs/design/wire-v0.schema.json" with { type: "json" };
import {
  ADMIN_METHODS,
  branchName,
  commentId,
  commitId,
  DEF_NAMES,
  type DefName,
  encodeDef,
  ERROR_CODES,
  executionId,
  FORGE_METHODS,
  gitRef,
  idempotencyKey,
  jobId,
  leaseId,
  parseAgentCommand,
  parseAgentEvent,
  parseCheckpointResult,
  parseDef,
  pullRequestUrl,
  repositoryUrl,
  subscriptionId,
  timestamp,
  toolInput,
  toolInputJson,
  WireViolation,
  WORKER_METHODS,
  workerId,
} from "../src/index.ts";
import { continuation, key, lease, newWork, patched, takeover, valid, without } from "./samples.ts";

const [startJob, , startPublishing, resumeJob] = valid.AgentCommand;
const [, , pushed, , , pushedQuestion, failed] = valid.WorkerResultInputValid;
const [completed, , , inputRequired, , ended] = valid.ResultEnvelope;
const [held, , stale] = valid.LeaseRenewEntry;
const [untargeted, onBranch] = valid.JobCreateParams;
const [, , , targetingPr] = valid.Job;

const PR = '"https://forge.example/pulls/7"';
const V4 = JSON.stringify(key);

/** Raw JSON that each def refuses. Members that are missing or not known are tested for every def below. */
const invalid: { readonly [K in DefName]: readonly [string, ...string[]] } = {
  EmptyObject: ["[]", "null", '""'],
  BooleanValue: ["0", '"true"', "null"],
  Uuid: ['"4F9C1F0E-8D1C-4C43-9A67-0D3C5A9B7E21"', '"4f9c1f0e8d1c4c439a670d3c5a9b7e21"', '""', "1"],
  UuidV7: [V4, '"01950000-0000-7000-c000-000000000001"', '"01950000-0000-7000-8000-00000000000A"', "null"],
  Timestamp: [
    '"2026-02-30T00:00:00.000Z"',
    '"2026-02-29T00:00:00.000Z"',
    '"2026-13-01T00:00:00.000Z"',
    '"2026-01-01T24:00:00.000Z"',
    '"2026-12-27T11:30:00Z"',
    '"2026-12-27T11:30:00.000000Z"',
    '"2026-12-27T11:30:00.000+00:00"',
    '"2026-12-27t11:30:00.000z"',
    "1766835000000",
  ],
  CommitHash: ['"0123456"', `"${"a".repeat(41)}"`, `"${"A".repeat(40)}"`],
  NonEmptyString: ['""', "null", "1"],
  SignedUrl: [patched("SignedUrl", '{"url":""}'), patched("SignedUrl", '{"expires_at":"2026-02-30T00:00:00.000Z"}')],
  SimpleErrorReason: ['"pr_conflict"', '""'],
  SimpleErrorData: ['{"reason":"pr_conflict"}'],
  PrConflictErrorData: [patched("PrConflictErrorData", '{"reason":"closed"}'), patched("PrConflictErrorData", `{"conflict_job_id":${V4}}`)],
  ErrorData: ["{}", '{"reason":"pr_conflict"}', '{"reason":"nonsense"}', `{"reason":"closed","conflict_job_id":"${newWork.job.id}"}`],
  WorkerNotificationPayload: ['{"type":"job_cancelled"}'],
  WorkerType: ['"vm"'],
  WorkerRole: ['"medium"'],
  WorkerTags: [
    patched("WorkerTags", '{"agents":[]}'),
    patched("WorkerTags", '{"agents":[""]}'),
    patched("WorkerTags", '{"gpu":null}'),
    patched("WorkerTags", '{"type":["host"]}'),
  ],
  RequiredTags: ['{"os":[]}', '{"os":"linux"}', '{"type":["vm"]}', '{"role":["medium"]}', '{"gpu":[""]}'],
  JobStatus: ['"done"', '"waiting"'],
  ResultReason: ['"done"'],
  ReleaseReason: ['"expired"'],
  WorkspaceMeta: [
    patched("WorkspaceMeta", '{"driver":"git"}'),
    patched("WorkspaceMeta", '{"baseSha":"main"}'),
    patched("WorkspaceMeta", '{"branch":""}'),
  ],
  Usage: [patched("Usage", '{"input_tokens":-1}'), patched("Usage", '{"output_tokens":1.5}'), patched("Usage", '{"cost_usd":-0.1}')],
  QuestionItem: ['{"text":""}', '{"text":"a","options":[]}', '{"text":"a","options":[""]}'],
  QuestionInput: [patched("QuestionInput", '{"id":""}'), patched("QuestionInput", '{"text":""}')],
  QuestionProjected: [patched("QuestionProjected", '{"commit":"main"}'), patched("QuestionProjected", '{"branch":null}')],
  WorkerResultInputWire: [
    patched("WorkerResultInputWire", '{"reason":"done"}'),
    patched("WorkerResultInputWire", '{"summary":null}'),
    patched("WorkerResultInputWire", '{"commit":"main"}'),
    patched("WorkerResultInputWire", '{"agent":""}'),
  ],
  WorkerResultInputValid: [
    without("WorkerResultInputValid", "pr", pushed),
    patched("WorkerResultInputValid", '{"agent":"pi"}'),
    patched("WorkerResultInputValid", '{"question":{"id":"q","text":"?"}}'),
    without("WorkerResultInputValid", "question", pushedQuestion),
    without("WorkerResultInputValid", "pr", pushedQuestion),
    patched("WorkerResultInputValid", '{"agent":"pi"}', pushedQuestion),
    patched("WorkerResultInputValid", `{"pr":${PR}}`, failed),
    patched("WorkerResultInputValid", `{"pr":${PR},"commit":"${"a".repeat(40)}"}`, failed),
    patched("WorkerResultInputValid", '{"question":{"id":"q","text":"?"}}', failed),
    patched("WorkerResultInputValid", `{"reason":"cancelled","pr":${PR}}`, failed),
  ],
  ResultEnvelope: [
    patched("ResultEnvelope", '{"agent":null}', completed),
    patched("ResultEnvelope", '{"agent_session_id":null}', completed),
    patched("ResultEnvelope", '{"question":null}', completed),
    without("ResultEnvelope", "question", inputRequired),
    patched("ResultEnvelope", `{"commit":"${"a".repeat(40)}"}`, inputRequired),
    patched("ResultEnvelope", `{"pr":${PR}}`, ended),
    patched("ResultEnvelope", `{"commit":"${"a".repeat(40)}"}`, ended),
    without("ResultEnvelope", "agent", ended),
  ],
  Job: [
    patched("Job", '{"target_branch":"b"}', targetingPr),
    patched("Job", '{"base_ref":null}'),
    patched("Job", '{"base_ref":""}'),
    patched("Job", '{"base_ref":null,"target_branch":"b"}'),
    patched("Job", '{"priority":101}'),
    patched("Job", '{"priority":-1}'),
    patched("Job", '{"weight":0}'),
    patched("Job", '{"idle_timeout":0.5}'),
    patched("Job", `{"reply_id":${V4}}`),
    patched("Job", '{"status":"done"}'),
  ],
  Execution: [
    patched("Execution", '{"agent":""}'),
    patched("Execution", '{"commit":"main"}'),
    patched("Execution", '{"result":{}}'),
    patched("Execution", '{"workspace":{}}'),
    patched("Execution", `{"id":${V4}}`),
  ],
  Comment: [patched("Comment", '{"author":"worker"}'), patched("Comment", '{"text":null}')],
  OpenQuestion: [patched("OpenQuestion", '{"question_id":""}')],
  WorkerSummary: [
    patched("WorkerSummary", '{"capacity":0}'),
    patched("WorkerSummary", '{"active":null}'),
    patched("WorkerSummary", '{"jobs":null}'),
  ],
  ResumeGrant: [
    patched("ResumeGrant", '{"reply":{"id":"x","text":"y"}}'),
    patched("ResumeGrant", `{"reply":{"id":"${newWork.job.id}","text":""}}`),
    patched("ResumeGrant", '{"checkpoint_download":null}'),
  ],
  PublishingGrant: [patched("PublishingGrant", '{"branch":""}'), patched("PublishingGrant", `{"work_execution_id":${V4}}`)],
  LeaseGrant: [
    JSON.stringify({ ...takeover, resume: continuation.resume }),
    JSON.stringify({ ...continuation, publishing: takeover.publishing }),
    without("LeaseGrant", "publishing", takeover),
    JSON.stringify({ ...newWork, publishing: takeover.publishing }),
    without("LeaseGrant", "resume", continuation),
    JSON.stringify({ ...newWork, resume: continuation.resume }),
    JSON.stringify({ ...newWork, job: { ...newWork.job, status: "running" } }),
    JSON.stringify({ ...newWork, job: { ...newWork.job, status: "queued" } }),
  ],
  WorkerSubscribeParams: [patched("WorkerSubscribeParams", '{"capacity":0}'), patched("WorkerSubscribeParams", '{"version":""}')],
  WorkerUnsubscribeParams: ['{"subscription":""}', '{"subscription":1}'],
  LeaseAcquireParams: [patched("LeaseAcquireParams", '{"slots":0}'), patched("LeaseAcquireParams", '{"execution_ids":["1"]}')],
  LeaseAcquireResult: [
    patched("LeaseAcquireResult", '{"lease_ttl":0}'),
    patched("LeaseAcquireResult", '{"notify_interval":0}'),
    patched("LeaseAcquireResult", '{"leases":[{}]}'),
  ],
  LeaseRenewParams: ['{"lease_ids":[]}', `{"lease_ids":["${lease}","${lease}"]}`, `{"lease_ids":[${V4}]}`],
  LeaseRenewEntry: [
    without("LeaseRenewEntry", "expires_at", held),
    without("LeaseRenewEntry", "checkpoint_upload", held),
    patched("LeaseRenewEntry", '{"status":"stale"}', held),
    patched("LeaseRenewEntry", '{"status":"active"}', stale),
    patched("LeaseRenewEntry", '{"expires_at":"2026-12-27T11:30:00.000Z"}', stale),
    patched("LeaseRenewEntry", '{"status":"expired"}', stale),
  ],
  LeaseRenewResult: ['{"leases":[]}', '{"leases":[{"status":"stale"}]}'],
  JobStartedParams: [patched("JobStartedParams", '{"key":"1"}'), patched("JobStartedParams", '{"agent":""}')],
  JobStartedResult: ['{"status":"running"}'],
  JobPublishingParams: [patched("JobPublishingParams", '{"key":""}'), patched("JobPublishingParams", `{"lease_id":${V4}}`)],
  JobFinishedParams: [patched("JobFinishedParams", '{"result":{"reason":"completed"}}')],
  CheckpointResult: [
    patched("CheckpointResult", '{"end":{"kind":"cancelled","summary":"","usage":{"input_tokens":0,"output_tokens":0}}}'),
    patched("CheckpointResult", '{"end":{"kind":"failed","summary":"","usage":{"input_tokens":0,"output_tokens":0}}}'),
    patched("CheckpointResult", '{"end":{"kind":"question","summary":"","usage":{"input_tokens":0,"output_tokens":0}}}'),
    patched("CheckpointResult", '{"end":{"kind":"completed","summary":""}}'),
    patched("CheckpointResult", '{"end":{"kind":"failed","id":"q","text":"?","usage":{"input_tokens":0,"output_tokens":0}}}'),
  ],
  PageParams: ['{"limit":0}', '{"after":null}', `{"after":${V4}}`],
  JobCreateParams: [
    patched("JobCreateParams", `{"target_pr":${PR}}`, onBranch),
    without("JobCreateParams", "base_ref", untargeted),
    without("JobCreateParams", "base_ref", onBranch),
    patched("JobCreateParams", '{"target_branch":null}'),
    patched("JobCreateParams", '{"prompt":""}'),
    patched("JobCreateParams", '{"priority":101}'),
    patched("JobCreateParams", '{"key":"1"}'),
  ],
  JobCreateResult: [`{"job_id":${V4}}`],
  JobGetParams: ['{"job_id":"1"}'],
  JobGetResult: [patched("JobGetResult", '{"executions":null}'), patched("JobGetResult", '{"job":{}}')],
  JobListResult: ['{"items":[{}],"next":null}', '{"items":[],"next":""}'],
  JobCancelParams: ['{"job_id":null}'],
  JobCancelResult: [patched("JobCancelResult", '{"status":"done"}')],
  JobDeleteParams: ['{"job_id":1}'],
  QuestionListResult: ['{"items":[{}],"next":null}', '{"items":{},"next":null}'],
  CommentListParams: [patched("CommentListParams", '{"limit":1.5}'), patched("CommentListParams", '{"after":""}')],
  CommentListResult: ['{"items":[{}],"next":null}', '{"items":[],"next":0}'],
  QuestionReplyParams: [patched("QuestionReplyParams", '{"text":""}'), patched("QuestionReplyParams", '{"key":null}')],
  QuestionReplyResult: [patched("QuestionReplyResult", `{"reply_id":${V4}}`)],
  ReplyResumeParams: [patched("ReplyResumeParams", '{"key":"1"}'), '{"reply_id":"1"}'],
  ReplyResumeResult: ['{"job_id":""}'],
  WorkerAddParams: ['{"host":""}'],
  WorkerAddResult: [patched("WorkerAddResult", '{"token":""}')],
  WorkerListResult: ['{"items":[{}],"next":null}', `{"items":[],"next":${V4}}`],
  PullRequest: [patched("PullRequest", '{"open":"yes"}'), patched("PullRequest", '{"body":null}')],
  ForgeFindPrParams: [patched("ForgeFindPrParams", '{"branch":""}')],
  ForgeFindPrResult: ['{"pr":{}}'],
  ForgeReadPrParams: ['{"url":""}'],
  ForgeReadPrResult: ['{"pr":null}'],
  ForgeCreatePrParams: [patched("ForgeCreatePrParams", '{"draft":"no"}'), patched("ForgeCreatePrParams", '{"base":""}')],
  ForgeCreatePrResult: ['{"pr":null}'],
  ForgeUpdatePrParams: [`{"url":${PR}}`, `{"url":${PR},"body":null}`, `{"url":${PR},"draft":"no"}`],
  AgentReply: [patched("AgentReply", '{"text":""}'), patched("AgentReply", `{"reply_id":${V4}}`)],
  AgentCommand: [
    without("AgentCommand", "session_id", resumeJob),
    without("AgentCommand", "work_execution_id", startPublishing),
    without("AgentCommand", "branch", startPublishing),
    patched("AgentCommand", '{"mode":"resume","role":"publishing"}', startJob),
    patched("AgentCommand", '{"mode":"resume"}', startPublishing),
    patched("AgentCommand", '{"mode":"continue"}', startJob),
    patched("AgentCommand", '{"role":"reviewer"}', startJob),
    without("AgentCommand", "mode", startJob),
    without("AgentCommand", "role", startJob),
    '{"type":"steer"}',
    '{"type":"steer","message":""}',
    '{"type":"abort","message":"now"}',
    '{"type":"stop"}',
  ],
  AgentEvent: [
    '{"type":"status","status":"session_started"}',
    '{"type":"status","status":"session_started","call_id":"c"}',
    '{"type":"status","status":"tool_running","session_id":"s"}',
    '{"type":"status","status":"tool_output","call_id":"c","seconds":-1}',
    '{"type":"message"}',
    '{"type":"tool_call","call_id":"c","name":"edit","input":[]}',
    '{"type":"tool_call","call_id":"c","name":"edit"}',
    '{"type":"tool_result","call_id":"c"}',
    '{"type":"usage","input_tokens":1}',
    '{"type":"question","question_id":"q","questions":[]}',
    '{"type":"result","outcome":"completed"}',
    '{"type":"result","outcome":"completed","error":"x"}',
    '{"type":"result","outcome":"error","summary":"x"}',
    '{"type":"result","outcome":"error","error":""}',
    '{"type":"done"}',
  ],
};

interface Shape {
  readonly required: readonly string[];
  readonly properties: object;
}

/** The shapes that the schema gives to the values of a def: one, or one for each branch. */
function shapesOf(name: DefName): readonly Shape[] {
  const def = schema.$defs[name];
  const branches = "oneOf" in def ? def.oneOf : [def];
  return branches.flatMap((branch) => {
    if ("$ref" in branch) return DEF_NAMES.filter((target) => branch.$ref === `#/$defs/${target}`).flatMap(shapesOf);
    return [{ required: "required" in branch ? branch.required : [], properties: "properties" in branch ? branch.properties : {} }];
  });
}

test("the catalogs are those of the schema: 78 defs, 22 methods, 18 errors", () => {
  expect(DEF_NAMES.map(String).sort()).toEqual(Object.keys(schema.$defs).sort());
  expect(DEF_NAMES).toHaveLength(78);

  const surfaces = [
    ...WORKER_METHODS.map((name) => [name, "worker"]),
    ...ADMIN_METHODS.map((name) => [name, "admin"]),
    ...FORGE_METHODS.map((name) => [name, "forge"]),
  ];
  expect(surfaces).toEqual(Object.entries(schema["x-methods"]).map(([name, { surface }]) => [name, surface]));
  expect([WORKER_METHODS.length, ADMIN_METHODS.length, FORGE_METHODS.length]).toEqual([7, 11, 4]);

  expect(ERROR_CODES.map(String).sort()).toEqual(Object.keys(schema["x-errors"]).sort());
  expect(ERROR_CODES).toHaveLength(18);
});

describe.each([...DEF_NAMES])("%s", (name) => {
  test("a valid value keeps its content", () => {
    for (const value of valid[name]) {
      const json = encodeDef(name, value);
      expect(parseDef(name, json)).toEqual(value);
      expect(encodeDef(name, parseDef(name, json))).toBe(json);
    }
  });

  test("an invalid value is refused", () => {
    for (const json of invalid[name]) {
      expect(() => parseDef(name, json), json).toThrow(WireViolation);
      expect(() => encodeDef(name, JSON.parse(json)), json).toThrow(WireViolation);
    }
  });

  if (!encodeDef(name, valid[name][0]).startsWith("{")) return;

  test("a member that the schema does not name is refused, at any depth", () => {
    for (const value of valid[name]) {
      // The input of a tool call belongs to the harness, so nothing is unknown in it.
      const json = encodeDef(name, value).replace(/"input":\{.*\}(?=\})/u, '"input":{}');
      for (const { index } of json.matchAll(/(?<!"input":)\{/gu)) {
        const rest = json.slice(index + 1);
        const extended = `${json.slice(0, index)}{"extra":1${rest.startsWith("}") ? "" : ","}${rest}`;
        expect(() => JSON.parse(extended), extended).not.toThrow();
        expect(() => parseDef(name, extended), extended).toThrow(WireViolation);
      }
    }
  });

  test("a member that the schema requires cannot be left out", () => {
    for (const value of valid[name]) {
      const members = Object.keys(value);
      const required = shapesOf(name)
        .filter((shape) => shape.required.every((member) => members.includes(member)))
        .filter((shape) => members.every((member) => Object.hasOwn(shape.properties, member)))
        .map((shape) => shape.required)
        .reduce((common, other) => common.filter((member) => other.includes(member)));
      for (const member of required) {
        expect(() => parseDef(name, without(name, member, value)), member).toThrow(WireViolation);
      }
    }
  });
});

test("text that is not JSON is refused, and the error does not repeat it", () => {
  expect(() => parseDef("WorkerAddResult", '{"token":"hidden"')).toThrow(new WireViolation("WorkerAddResult: not JSON"));
  expect(() => parseDef("EmptyObject", "")).toThrow(WireViolation);
});

test("an error names the def and the place, and not the value", () => {
  expect(() => parseDef("JobGetResult", patched("JobGetResult", '{"executions":["hidden"]}'))).toThrow(
    new WireViolation("JobGetResult: /executions/0 must be object"),
  );
});

test("the parsers of files and of agent streams take a line of text", () => {
  expect(parseAgentCommand('{"type":"abort"}')).toEqual({ type: "abort" });
  expect(() => parseAgentCommand('{"type":"message","text":""}')).toThrow(WireViolation);
  expect(parseAgentEvent('{"type":"message","text":"hi"}\n')).toEqual({ type: "message", text: "hi" });
  expect(() => parseAgentEvent('{"type":"abort"}')).toThrow(WireViolation);
  const [checkpoint] = valid.CheckpointResult;
  expect(parseCheckpointResult(JSON.stringify(checkpoint))).toEqual(checkpoint);
  expect(() => parseCheckpointResult("{}")).toThrow(WireViolation);
});

describe("constructors", () => {
  const v7 = "01950000-0000-7000-8000-000000000001";
  test.each([
    ["jobId", jobId, v7, key],
    ["executionId", executionId, v7, key],
    ["leaseId", leaseId, v7, key],
    ["workerId", workerId, v7, key],
    ["commentId", commentId, v7, key],
    ["subscriptionId", subscriptionId, "s", ""],
    ["branchName", branchName, "main", ""],
    ["pullRequestUrl", pullRequestUrl, "https://forge.example/pulls/1", ""],
    ["repositoryUrl", repositoryUrl, "file:///repo.git", ""],
    ["gitRef", gitRef, "v1", ""],
    ["idempotencyKey", idempotencyKey, key, "1"],
    ["commitId", commitId, "a".repeat(40), "a".repeat(39)],
    ["timestamp", timestamp, "2028-02-29T00:00:00.000Z", "2026-02-29T00:00:00.000Z"],
  ] as const)("%s returns a valid value as it is and refuses any other", (name, construct, good, bad) => {
    expect<string>(construct(good)).toBe(good);
    expect(() => construct(bad)).toThrow(WireViolation);
    expect(() => construct(bad)).toThrow(name);
  });

  test("the input of a tool is any object, and its text can be read again", () => {
    const json = '{"path":"a","nested":{"list":[1,null,"x"]}}';
    expect(toolInputJson(toolInput(json))).toBe(json);
    for (const bad of ["[]", "null", '"a"', "1", "{"]) expect(() => toolInput(bad), bad).toThrow(WireViolation);
  });
});
