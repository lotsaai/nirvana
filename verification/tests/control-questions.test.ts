import { expect, test } from "bun:test";
import { branchName, pullRequestUrl } from "@nirvana/wire";
import type { JobCreateParams, WorkerResultInputWire } from "@nirvana/wire";
import {
  ASKING,
  COMMIT,
  COMPLETED,
  FAILED,
  JOB,
  OTHER_COMMIT,
  REPO,
  TAGS,
  only,
  refused,
  rejection,
  startPlane,
  workspaceOf,
} from "../src/plane.ts";

const PR = pullRequestUrl("https://forge.test/pr/1");
const PUSHED: WorkerResultInputWire = { ...ASKING, commit: OTHER_COMMIT, pr: PR };
const PR_JOB: JobCreateParams = { title: "", prompt: "p", repo: REPO, target_pr: PR };

/** A control plane with a job that has ended with a question. */
async function asked(result: WorkerResultInputWire = ASKING, params: JobCreateParams = JOB) {
  const plane = await startPlane();
  const worker = await plane.join({ ...TAGS, agents: ["claude", "pi"] });
  const job = await plane.create(params);
  const grant = await worker.claimAndPublish("question");
  await worker.finish(grant, result);
  const reply = (text = "The first", key = plane.newKey()) => plane.admin.call("question_reply", { job_id: job, text, key });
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
  if (!first) throw new Error("expected the first question");
  expect(await admin.call("question_list", { limit: 1 })).toMatchObject({ items: [{ job_id: job }], next: first.comment_id });
  expect(await admin.call("question_list", { limit: 1, after: first.comment_id })).toMatchObject({
    items: [{ job_id: second }],
    next: null,
  });

  const { reply_id, job_id } = await reply();
  expect(job_id).not.toBe(job);
  expect(await jobOf(job_id)).toMatchObject({ id: job_id, reply_id, status: "queued" });
  expect((await admin.call("question_list", {})).items.map(({ job_id }) => job_id)).toEqual([second]);
  const comments = await admin.call("comment_list", { job_id: job });
  expect(comments).toMatchObject({
    items: [
      { id: first.comment_id, author: "agent", text: "Which one?" },
      { id: reply_id, author: "admin", text: "The first" },
    ],
    next: null,
  });
  expect(await admin.call("comment_list", { job_id: job, limit: 1 })).toMatchObject({ next: first.comment_id });
  expect(only((await admin.call("comment_list", { job_id: job, after: first.comment_id })).items).id).toBe(reply_id);
});

test("the continuation takes over the settings, for the agent that asked only", async () => {
  const settings = { model: "m", thinking_effort: "high", priority: 70, weight: 2, idle_timeout: 9 };
  const params = { ...JOB, ...settings, target_branch: branchName("release"), required_tags: { os: ["linux"], agents: ["claude", "pi"] } };
  const { worker, grant, jobOf, reply, join, expectCheckpoint } = await asked(ASKING, params);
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
  const { admin, worker, create, grant, reply, expectCheckpoint } = await asked();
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
  const { admin, create, job, reply, newKey } = await asked();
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
  const { admin, create } = await startPlane();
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
  expect(await rejection(admin.call("reply_resume", { reply_id }))).toMatchObject({
    refusal: { code: -32008, data: { conflict_job_id: next } },
  });
});

test("a reply is resumed again only after its latest job failed, was cancelled or was deleted", async () => {
  const { admin, worker, reply, jobOf, newKey } = await asked();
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
  const { job_id: fourth } = await resume();
  expect([first, second, third]).not.toContain(fourth);
  expect(await jobOf(fourth)).toMatchObject({ id: fourth, reply_id, status: "queued" });
  const grant = await worker.claimAndPublish();
  expect(grant.job.id).toBe(fourth);
  expect(grant.resume?.reply.id).toBe(reply_id);
  await refused(resume(), -32010);
  await worker.finish(grant, COMPLETED);
  await refused(resume(), -32010);
});

test("a reply whose only job was deleted can be resumed, and a question is no reply", async () => {
  const { admin, reply, job, jobOf } = await asked();
  const { reply_id, job_id } = await reply();
  await admin.call("job_delete", { job_id });
  const { job_id: resumed } = await admin.call("reply_resume", { reply_id });
  expect(resumed).not.toBe(job_id);
  expect(await jobOf(resumed)).toMatchObject({ id: resumed, reply_id, status: "queued" });
  const [question] = (await admin.call("comment_list", { job_id: job })).items;
  if (!question) throw new Error("expected the question");
  await refused(admin.call("reply_resume", { reply_id: question.id }), -32006);
});

test("a question on an existing PR without a push continues from its original branch and base", async () => {
  const { job, grant, executionsOf, reply, jobOf, worker } = await asked(ASKING, PR_JOB);
  const { branch } = workspaceOf(grant.execution_id);
  const work = only(await executionsOf(job));
  expect(work).toMatchObject({
    commit: null,
    pr: PR,
    result: { reason: "input_required", pr: PR, question: { execution_id: grant.execution_id, branch, commit: COMMIT } },
  });
  expect(work.result).not.toHaveProperty("commit");
  const { job_id } = await reply();
  expect((await jobOf(job_id)).target_pr).toBe(PR);
  expect((await worker.claimOne()).resume?.question).toEqual(work.result?.question);
});

test.each(["leased", "running", "cancelling", "requeued", "input_required"] as const)(
  "reply_resume cannot fork a continuation that is %s",
  async (stage) => {
    const { admin, worker, reply, jobOf, expiry, upload } = await asked();
    const { reply_id, job_id } = await reply();
    const grant = await worker.claimOne();
    if (stage !== "leased") await worker.start(grant);
    if (stage === "cancelling") await admin.call("job_cancel", { job_id });
    if (stage === "requeued") await expiry(grant);
    if (stage === "input_required") {
      await upload(grant.checkpoint_upload);
      await worker.publish(grant);
      await worker.finish(grant, { ...ASKING, question: { id: "another", text: "What next?" } });
    }
    expect((await jobOf(job_id)).status).toBe(stage === "requeued" ? "queued" : stage);
    const before = await admin.call("job_list", {});
    await refused(admin.call("reply_resume", { reply_id }), -32010);
    expect(await admin.call("job_list", {})).toEqual(before);
  },
);
