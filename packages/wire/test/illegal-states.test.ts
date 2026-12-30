import { expect, test } from "bun:test";
import {
  type AgentCommand,
  type DefName,
  type Defs,
  encodeDef,
  type ForgeFault,
  type Job,
  type JobCreateParams,
  type LeaseGrant,
  type LeaseRenewEntry,
  refTo,
  WireViolation,
  type WorkerResultInputValid,
} from "../src/index.ts";
import {
  at,
  baseRef,
  branch,
  commit,
  continuation,
  continuedJob,
  execution,
  lease,
  newWork,
  pr,
  publishing,
  publishingJob,
  queuedJob,
  repo,
  resume,
  signed,
  takeover,
  usage,
} from "./samples.ts";

/** The compiler refuses each value below, which the check of the repository proves, and so does the schema. */
const refused = <K extends DefName>(name: K, value: Defs[K]): void => {
  expect(() => encodeDef(name, value)).toThrow(WireViolation);
};

const creation = { title: "", prompt: "Fix the build", repo } as const;
const run = {
  type: "run",
  agent: "claude",
  execution_id: execution,
  workspace: "/work/1",
  session_dir: "/sessions/1",
  prompt: "",
} as const;
const { job: _, ...lent } = newWork;

test("a job has a target pr or a target branch, and a base unless it has a target pr", () => {
  // @ts-expect-error both targets
  const both: JobCreateParams = { ...creation, base_ref: baseRef, target_pr: pr, target_branch: branch };
  refused("JobCreateParams", both);
  // @ts-expect-error neither a base nor a target pr
  const baseless: JobCreateParams = { ...creation };
  refused("JobCreateParams", baseless);
  // @ts-expect-error a target branch does not replace the base
  const branchOnly: JobCreateParams = { ...creation, target_branch: branch };
  refused("JobCreateParams", branchOnly);
  // @ts-expect-error both targets
  const bothStored: Job = { ...continuedJob, target_branch: branch };
  refused("Job", bothStored);
  // @ts-expect-error neither a base nor a target pr
  const baselessStored: Job = { ...queuedJob, base_ref: null };
  refused("Job", baselessStored);
});

test("a lease has one purpose", () => {
  // @ts-expect-error resume and publishing
  const both: LeaseGrant = { ...takeover, resume };
  refused("LeaseGrant", both);
  // @ts-expect-error a job in publishing without its publication
  const lostWork: LeaseGrant = { ...lent, job: publishingJob };
  refused("LeaseGrant", lostWork);
  // @ts-expect-error a publication for a job that is not in publishing
  const early: LeaseGrant = { ...newWork, publishing };
  refused("LeaseGrant", early);
  // @ts-expect-error a reply without resume
  const unanswered: LeaseGrant = { ...lent, job: continuedJob };
  refused("LeaseGrant", unanswered);
  // @ts-expect-error resume without a reply
  const noReply: LeaseGrant = { ...newWork, resume };
  refused("LeaseGrant", noReply);
  // @ts-expect-error a status that no lease starts with
  const running: LeaseGrant = { ...continuation, job: { ...continuedJob, status: "running" } };
  refused("LeaseGrant", running);
});

test("a run has what its mode and its role need", () => {
  // @ts-expect-error resume without session_id
  const sessionless: AgentCommand = { ...run, mode: "resume", role: "job" };
  refused("AgentCommand", sessionless);
  // @ts-expect-error publishing without branch
  const branchless: AgentCommand = { ...run, mode: "start", role: "publishing", work_execution_id: execution };
  refused("AgentCommand", branchless);
  // @ts-expect-error publishing without work_execution_id
  const workless: AgentCommand = { ...run, mode: "start", role: "publishing", branch };
  refused("AgentCommand", workless);
  // @ts-expect-error a resumed publishing run without session_id
  const both: AgentCommand = { ...run, mode: "resume", role: "publishing", branch, work_execution_id: execution };
  refused("AgentCommand", both);
});

test("a result has what its reason admits", () => {
  // @ts-expect-error commit without pr
  const unpublished: WorkerResultInputValid = { reason: "completed", summary: "", usage, commit };
  refused("WorkerResultInputValid", unpublished);
  // @ts-expect-error input_required without question
  const speechless: WorkerResultInputValid = { reason: "input_required", summary: "", usage };
  refused("WorkerResultInputValid", speechless);
  // @ts-expect-error failed with pr
  const published: WorkerResultInputValid = { reason: "failed", summary: "", usage, pr };
  refused("WorkerResultInputValid", published);
});

test("a stale lease has nothing left, and a held one has all", () => {
  // @ts-expect-error stale with expires_at
  const stale: LeaseRenewEntry = { lease_id: lease, status: "stale", expires_at: at };
  refused("LeaseRenewEntry", stale);
  // @ts-expect-error active without checkpoint_upload
  const active: LeaseRenewEntry = { lease_id: lease, status: "active", expires_at: at };
  refused("LeaseRenewEntry", active);
  // @ts-expect-error stale with checkpoint_upload
  const uploading: LeaseRenewEntry = { lease_id: lease, status: "stale", checkpoint_upload: signed };
  refused("LeaseRenewEntry", uploading);
});

test("a forge call is only refused for a reason of its own", () => {
  const faults: readonly ForgeFault[] = [
    { method: "forge_find_pr", reason: "transient_error" },
    { method: "forge_read_pr", reason: "not_found" },
    { method: "forge_create_pr", reason: "already_open" },
    { method: "forge_update_pr", reason: "closed" },
    // @ts-expect-error closed on forge_read_pr
    { method: "forge_read_pr", reason: "closed" },
    // @ts-expect-error not_found on forge_find_pr
    { method: "forge_find_pr", reason: "not_found" },
    // @ts-expect-error already_open on forge_update_pr
    { method: "forge_update_pr", reason: "already_open" },
  ];
  expect(faults).toHaveLength(7);
  // @ts-expect-error unknown schema definition
  expect(() => refTo("NotADef")).toBeDefined();
});
