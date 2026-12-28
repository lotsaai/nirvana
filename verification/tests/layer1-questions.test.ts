import { expect, test } from "bun:test";
import { branchName, pullRequestUrl } from "@nirvana/wire";
import type { JobCreateParams, WorkerResultInputWire } from "@nirvana/wire";
import { COMMIT, OTHER_COMMIT, rejection, REPO, TAGS, useCleanup } from "./helpers.ts";
import { ASKING, COMPLETED, expectCheckpoint, FAILED, JOB, newKey, only, refused, startPlane, workspaceOf } from "./layer1-helpers.ts";

const defer = useCleanup();
const PR = pullRequestUrl("https://forge.test/pr/1");
const PUSHED: WorkerResultInputWire = { ...ASKING, commit: OTHER_COMMIT, pr: PR };
const PR_JOB: JobCreateParams = { title: "", prompt: "p", repo: REPO, target_pr: PR };

/** A control plane with a job that has ended with a question. */
async function asked(result: WorkerResultInputWire = ASKING, params: JobCreateParams = JOB) {
  const plane = await startPlane(defer);
  const worker = await plane.join({ ...TAGS, agents: ["claude", "pi"] });
  const job = await plane.create(params);
  const grant = await worker.claimAndPublish("question");
  await worker.finish(grant, result);
  const reply = (text = "The first", key = newKey()) => plane.admin.call("question_reply", { job_id: job, text, key });
  return { ...plane, worker, job, grant, reply };
}

test("a question ends the job, and is listed until it is answered", async () => {
  const { admin, worker, create, job, grant, jobOf, executionsOf, reply } = await asked();
  expect((await jobOf(job)).status).toBe("input_required");
  const { result } = only(await executionsOf(job));
  // Nothing was pushed: the work goes on from the base, and there is no PR branch.
  expect(result?.question).toEqual({ id: "question-1", text: "Which one?", commit: COMMIT, execution_id: grant.execution_id });

  const second = await create();
  await worker.finish(await worker.claimAndPublish("question"), { ...ASKING, question: { id: "question-2", text: "And now?" } });
  const { items, next } = await admin.call("question_list", {});
  expect(next).toBeNull();
  expect(items).toMatchObject([
    { job_id: job, question_id: "question-1", text: "Which one?" },
    { job_id: second, question_id: "question-2", text: "And now?" },
  ]);
  const [first] = items;
  expect(await admin.call("question_list", { limit: 1 })).toMatchObject({ items: [{ job_id: job }], next: first?.comment_id });
  expect(await admin.call("question_list", { limit: 1, after: first?.comment_id })).toMatchObject({
    items: [{ job_id: second }],
    next: null,
  });

  const { reply_id } = await reply();
  expect((await admin.call("question_list", {})).items.map(({ job_id }) => job_id)).toEqual([second]);
  const comments = await admin.call("comment_list", { job_id: job });
  expect(comments).toMatchObject({
    items: [
      { id: first?.comment_id, author: "agent", text: "Which one?" },
      { id: reply_id, author: "admin", text: "The first" },
    ],
    next: null,
  });
  expect(await admin.call("comment_list", { job_id: job, limit: 1 })).toMatchObject({ next: first?.comment_id });
  expect((await admin.call("comment_list", { job_id: job, after: first?.comment_id })).items).toHaveLength(1);
});

test("the continuation takes over the settings, for the agent that asked only", async () => {
  const settings = { model: "m", thinking_effort: "high", priority: 70, weight: 2, idle_timeout: 9 };
  const params = { ...JOB, ...settings, target_branch: branchName("release"), required_tags: { os: ["linux"], agents: ["claude", "pi"] } };
  const { worker, grant, jobOf, reply, join } = await asked(ASKING, params);
  const { reply_id, job_id } = await reply();
  const { title, prompt, repo, base_ref, target_branch } = params;
  expect(await jobOf(job_id)).toMatchObject({
    ...settings,
    title,
    prompt,
    repo,
    base_ref,
    target_branch,
    target_pr: null,
    required_tags: {
      os: ["linux"],
      agents: ["claude"],
    },
    reply_id,
    status: "queued",
  });

  expect(await (await join({ ...TAGS, agents: ["pi"] })).claim()).toEqual([]);
  const continued = await worker.claimOne();
  expect(continued.publishing).toBeUndefined();
  expect(continued.resume).toMatchObject({
    execution_id: grant.execution_id,
    agent_session_id: `session-${grant.execution_id}`,
    question: { id: "question-1", text: "Which one?", commit: COMMIT, execution_id: grant.execution_id },
    reply: { id: reply_id, text: "The first" },
  });
  const renewed = await worker.renew(continued);
  for (const download of [continued.resume?.checkpoint_download, renewed.checkpoint_download]) {
    await expectCheckpoint(download, worker.archives.get(grant.execution_id));
  }
});

test("each continuation downloads the checkpoint of its own question", async () => {
  const { admin, worker, create, grant, reply } = await asked();
  const second = await create();
  const other = await worker.claimAndPublish("question");
  await worker.finish(other, ASKING);
  const [first, last] = [grant, other].map(({ execution_id }) => worker.archives.get(execution_id));
  expect(Buffer.from(first ?? []).equals(last ?? new Uint8Array())).toBe(false);

  // Answered in the other order, so that neither the first nor the latest checkpoint is right for both.
  const { job_id: continuesSecond } = await admin.call("question_reply", { job_id: second, text: "Yes" });
  const { job_id: continuesFirst } = await reply();
  const grants = await worker.claim();
  expect(grants.map((each) => each.job.id)).toEqual([continuesSecond, continuesFirst]);
  for (const [index, archive] of [last, first].entries()) {
    const continued = only(grants.slice(index, index + 1));
    expect(continued.resume?.execution_id).toBe(index === 0 ? other.execution_id : grant.execution_id);
    await expectCheckpoint(continued.resume?.checkpoint_download, archive);
    await expectCheckpoint((await worker.renew(continued)).checkpoint_download, archive);
  }
});

test("the continuation works on the draft PR when there is one", async () => {
  const { worker, grant, jobOf, executionsOf, job, reply } = await asked(PUSHED, { ...JOB, target_branch: branchName("release") });
  const { branch } = workspaceOf(grant.execution_id);
  const execution = only(await executionsOf(job));
  expect(execution).toMatchObject({ branch, commit: OTHER_COMMIT, pr: PR });
  expect(execution.result).toMatchObject({ pr: PR, question: { branch, commit: OTHER_COMMIT } });
  const { job_id } = await reply();
  expect(await jobOf(job_id)).toMatchObject({ target_pr: PR, target_branch: null, base_ref: "main" });
  expect((await worker.claimOne()).resume?.question).toMatchObject({ branch, commit: OTHER_COMMIT });
});

test("a question is answered once, and a repeated reply is answered again", async () => {
  const { admin, create, job, reply } = await asked();
  const key = newKey();
  const first = await reply("The first", key);
  expect(await reply("Another", key)).toEqual(first);
  await refused(reply(), -32009);
  await refused(create({ ...JOB, key }), -32602);
  await refused(admin.call("reply_resume", { reply_id: first.reply_id, key }), -32602);
  expect((await admin.call("comment_list", { job_id: job })).items).toHaveLength(2);
  // The key of the reply lives as long as its job, but the question stays answered.
  await admin.call("job_delete", { job_id: first.job_id });
  await refused(reply("Again", key), -32009);
});

test("a job that has not asked has nothing to reply to", async () => {
  const { admin, create } = await startPlane(defer);
  await refused(admin.call("question_reply", { job_id: await create(), text: "x" }), -32006);
});

test("a reply waits until the PR is free, and a refused one stores nothing", async () => {
  const { admin, create, job, reply } = await asked(PUSHED);
  const busy = await create(PR_JOB);
  expect(await rejection(reply())).toMatchObject({ refusal: { code: -32008, data: { conflict_job_id: busy } } });
  expect((await admin.call("comment_list", { job_id: job })).items).toHaveLength(1);
  await admin.call("job_cancel", { job_id: busy });
  const { reply_id, job_id } = await reply();

  await admin.call("job_cancel", { job_id });
  const next = await create(PR_JOB);
  expect(await rejection(admin.call("reply_resume", { reply_id }))).toMatchObject({ refusal: { data: { conflict_job_id: next } } });
});

test("a reply is resumed again only after its latest job failed, was cancelled or was deleted", async () => {
  const { admin, worker, reply, jobOf } = await asked();
  const { reply_id, job_id: first } = await reply();
  const key = newKey();
  const resume = (own = newKey()) => admin.call("reply_resume", { reply_id, key: own });
  await refused(resume(), -32010);
  await worker.finish(await worker.claimOne(), FAILED);
  const { job_id: second } = await resume(key);
  expect(second).not.toBe(first);
  expect(await jobOf(second)).toMatchObject({ reply_id, required_tags: { agents: ["claude"] } });
  expect(await resume(key)).toEqual({ job_id: second });
  await refused(resume(), -32010);

  await admin.call("job_cancel", { job_id: second });
  const { job_id: third } = await resume();
  // The latest one that is left is the cancelled one.
  await admin.call("job_delete", { job_id: third });
  await resume();
  const grant = await worker.claimAndPublish();
  expect(grant.resume?.reply.id).toBe(reply_id);
  await refused(resume(), -32010);
  await worker.finish(grant, COMPLETED);
  await refused(resume(), -32010);
});

test("a reply whose only job was deleted can be resumed, and a question is no reply", async () => {
  const { admin, reply, job } = await asked();
  const { reply_id, job_id } = await reply();
  await admin.call("job_delete", { job_id });
  await admin.call("reply_resume", { reply_id });
  const [question] = (await admin.call("comment_list", { job_id: job })).items;
  if (!question) throw new Error("expected the question");
  await refused(admin.call("reply_resume", { reply_id: question.id }), -32006);
});
