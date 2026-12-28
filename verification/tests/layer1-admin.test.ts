import { expect, test } from "bun:test";
import { branchName, commentId, gitRef, jobId, pullRequestUrl } from "@nirvana/wire";
import type { JobId, JobStatus } from "@nirvana/wire";
import { rejection, REPO, TAGS, useCleanup } from "./helpers.ts";
import { ASKING, CANCELLED, COMPLETED, FAILED, JOB, newKey, only, refused, startPlane } from "./layer1-helpers.ts";

const defer = useCleanup();
const PR = pullRequestUrl("https://forge.test/pr/1");
const PR_JOB = { title: "Title", prompt: "Prompt", repo: REPO, target_pr: PR };
const NOBODY = jobId("01950000-0000-7000-8000-000000000001");
const NO_REPLY = commentId("01950000-0000-7000-8000-000000000001");

test("a job gets the documented defaults, and keeps what it is given", async () => {
  const { admin, create } = await startPlane(defer);
  const plain = await create();
  const { job, executions } = await admin.call("job_get", { job_id: plain });
  expect(executions).toEqual([]);
  expect(job).toEqual({
    id: plain,
    title: "Title",
    prompt: "Prompt",
    repo: REPO,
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
    status: "queued",
    created_at: job.created_at,
  });
  const settings = {
    required_tags: { os: ["linux"], agents: ["pi"] },
    model: "m",
    thinking_effort: "high",
    priority: 0,
    weight: 3,
    idle_timeout: 7,
  };
  const target = { target_branch: branchName("release") };
  const full = await create({ ...JOB, ...settings, ...target });
  expect((await admin.call("job_get", { job_id: full })).job).toMatchObject({ ...settings, ...target });
  expect((await admin.call("job_get", { job_id: await create(PR_JOB) })).job).toMatchObject({ target_pr: PR, base_ref: null });
});

test("a job has a target PR or a target branch, and a base unless it has a PR", async () => {
  const { admin } = await startPlane(defer);
  const base = { title: "", prompt: "p", repo: REPO };
  for (const params of [base, { ...base, base_ref: "main", target_pr: PR, target_branch: "b" }, { ...base, target_branch: "b" }]) {
    const text = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "job_create", params });
    expect(await admin.raw("job_create", text)).toMatchObject({ refusal: { code: -32602 } });
  }
  expect((await admin.call("job_list", {})).items).toEqual([]);
});

test("an unknown job is not found", async () => {
  const { admin } = await startPlane(defer);
  for (const method of ["job_get", "job_cancel", "job_delete", "comment_list"] as const) {
    await refused(admin.call(method, { job_id: NOBODY }), -32006);
  }
  await refused(admin.call("question_reply", { job_id: NOBODY, text: "x" }), -32006);
  await refused(admin.call("reply_resume", { reply_id: NO_REPLY }), -32006);
});

test("a key repeats its creation while the job exists, before any other check", async () => {
  const { admin, create } = await startPlane(defer);
  const key = newKey();
  const job = await create({ ...PR_JOB, key });
  // Without the key this would be a conflict.
  expect(await create({ ...PR_JOB, key })).toBe(job);
  // The params are checked first, then the key, then whether the job and the reply exist.
  const invalid = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "job_create", params: { key } });
  expect(await admin.raw("job_create", invalid)).toMatchObject({ refusal: { code: -32602 } });
  await refused(admin.call("question_reply", { key, job_id: NOBODY, text: "x" }), -32602);
  await refused(admin.call("reply_resume", { key, reply_id: NO_REPLY }), -32602);
  expect((await admin.call("job_list", {})).items).toHaveLength(1);

  await admin.call("job_delete", { job_id: job });
  expect(await create({ ...JOB, key })).not.toBe(job);
});

test("a PR has one job that has not ended, and the refusal names it", async () => {
  const { admin, create } = await startPlane(defer);
  const job = await create(PR_JOB);
  expect(await rejection(create(PR_JOB))).toMatchObject({ refusal: { code: -32008, data: { conflict_job_id: job } } });
  await create({ ...PR_JOB, target_pr: pullRequestUrl("https://forge.test/pr/2") });
  await admin.call("job_cancel", { job_id: job });
  await create(PR_JOB);
});

test("pages are in id order, start after the cursor, and the last one says so even when it is full", async () => {
  const { admin, create, addWorker } = await startPlane(defer);
  const jobs = [await create(), await create(), await create(), await create()] as const;
  expect(jobs.toSorted()).toEqual([...jobs]);
  const page = async (params: { after?: JobId; limit?: number }) => {
    const { items, next } = await admin.call("job_list", params);
    return [items.map(({ id }) => id), next];
  };
  const [first, second, third, last] = jobs;
  expect(await page({})).toEqual([[...jobs], null]);
  expect(await page({ limit: 4 })).toEqual([[...jobs], null]);
  expect(await page({ limit: 2 })).toEqual([[first, second], second]);
  expect(await page({ limit: 2, after: second })).toEqual([[third, last], null]);
  expect(await page({ after: last })).toEqual([[], null]);
  // The cursor is a position, not a job.
  expect(await page({ after: NOBODY, limit: 1 })).toEqual([[first], first]);

  const workers = [await addWorker(), await addWorker()].map(({ id }) => id);
  const head = await admin.call("worker_list", { limit: 1 });
  expect(head).toMatchObject({ items: [{ id: workers[0] }], next: workers[0] });
  expect(await admin.call("worker_list", { limit: 1, after: workers[0] })).toMatchObject({ items: [{ id: workers[1] }], next: null });
});

test("without a limit, a page has 50 items", async () => {
  const { admin, create } = await startPlane(defer);
  const jobs: JobId[] = [];
  for (let index = 0; index < 51; index += 1) jobs.push(await create());
  const { items, next } = await admin.call("job_list", {});
  expect([items.length, next]).toEqual([50, jobs.at(49) ?? null]);
});

test("only a queued job that nobody has claimed is deleted", async () => {
  const { admin, create, join, jobOf } = await startPlane(defer);
  const worker = await join();
  const undeletable = async (job_id: JobId, status: JobStatus) => {
    await refused(admin.call("job_delete", { job_id }), -32011);
    expect((await jobOf(job_id)).status).toBe(status);
  };
  const queued = await create();
  expect(await admin.call("job_delete", { job_id: queued })).toEqual({});
  await refused(admin.call("job_get", { job_id: queued }), -32006);

  // The refused deletion leaves the key with its job.
  const key = newKey();
  const unclaimed = await create({ ...JOB, key });
  await admin.call("job_cancel", { job_id: unclaimed });
  await undeletable(unclaimed, "cancelled");
  expect(await create({ ...JOB, key })).toBe(unclaimed);

  const failed = await create();
  const failing = await worker.claimOne();
  await undeletable(failed, "leased");
  await worker.start(failing);
  await undeletable(failed, "running");
  await worker.finish(failing, FAILED);
  await undeletable(failed, "failed");

  const cancelled = await create();
  const cancelling = await worker.claimOne();
  await admin.call("job_cancel", { job_id: cancelled });
  await undeletable(cancelled, "cancelling");
  await worker.finish(cancelling, CANCELLED);
  await undeletable(cancelled, "cancelled");

  for (const [outcome, result, status] of [
    ["completed", COMPLETED, "completed"],
    ["question", ASKING, "input_required"],
  ] as const) {
    const job = await create();
    const grant = await worker.claimAndPublish(outcome);
    await undeletable(job, "publishing");
    await worker.finish(grant, result);
    await undeletable(job, status);
  }
});

test("a cancel ends a queued job at once, and leaves an ended one as it is", async () => {
  const { admin, create, join } = await startPlane(defer);
  const worker = await join();
  const queued = await create();
  for (let times = 0; times < 2; times += 1) {
    expect(await admin.call("job_cancel", { job_id: queued })).toEqual({ job_id: queued, status: "cancelled" });
  }
  expect(await worker.claim()).toEqual([]);
  const failed = await create();
  await worker.finish(await worker.claimOne(), FAILED);
  expect(await admin.call("job_cancel", { job_id: failed })).toEqual({ job_id: failed, status: "failed" });
});

test("the list of workers has the jobs of each while it holds their leases", async () => {
  const { create, join, summaryOf } = await startPlane(defer);
  const worker = await join();
  const other = await join({ ...TAGS, os: "macos" });
  const jobs = [await create(), await create()];
  const [first] = await worker.claim();
  expect((await summaryOf(worker)).jobs).toEqual(jobs);
  expect((await summaryOf(other)).jobs).toEqual([]);
  await worker.finish(only([first].flatMap((grant) => grant ?? [])), FAILED);
  expect((await summaryOf(worker)).jobs).toEqual(jobs.slice(1));
});
