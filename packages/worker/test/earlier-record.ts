import { branchName, commitId, executionId, gitRef, idempotencyKey, jobId, leaseId, repositoryUrl, timestamp } from "@nirvana/wire";
import type { EarlierRecord } from "../src/index.ts";

const id = (last: number) => `01950000-0000-7000-8000-${String(last).padStart(12, "0")}`;
const time = timestamp("2026-03-04T05:06:07.000Z");
export const execution = executionId(id(1));
export const runs = {
  isStarted: true,
  sessionId: "session",
  resumes: 1,
  steer: null,
  usage: { input_tokens: 1, output_tokens: 2 },
  end: null,
};
export const EARLIER = {
  grant: {
    lease_id: leaseId(id(2)),
    execution_id: execution,
    expires_at: time,
    checkpoint_upload: { url: "https://storage.test/upload", expires_at: time },
    job: {
      id: jobId(id(3)),
      title: "Title",
      prompt: "Prompt",
      repo: repositoryUrl("https://forge.test/r.git"),
      base_ref: gitRef("main"),
      target_pr: null,
      target_branch: null,
      required_tags: {},
      model: null,
      thinking_effort: null,
      priority: 50,
      weight: 1,
      idle_timeout: 3600,
      reply_id: null,
      status: "leased",
      created_at: time,
    },
  },
  leaseTtl: 30,
  agent: "pi",
  keys: { started: idempotencyKey(id(4)), publishing: idempotencyKey(id(5)), finished: idempotencyKey(id(6)) },
  isReported: false,
  process: { pid: 4711, group: 4711, start: 12, startSinceBoot: 34 },
  job: runs,
  publication: {
    snapshot: null,
    publisher: null,
    message: null,
    commit: null,
    isUploaded: false,
    isStored: false,
    isPushed: false,
    stage: null,
    retries: 0,
    failure: null,
  },
  workspace: {
    driver: "worktree",
    path: "/data/workspace",
    branch: branchName("nirvana/one"),
    repoPath: "/data/mirror",
    baseSha: commitId("a".repeat(40)),
    baseRef: gitRef("main"),
  },
  isWorkspaceReady: true,
  result: null,
} satisfies EarlierRecord;
