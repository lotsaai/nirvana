import { expect, test } from "bun:test";
import { pullRequestUrl } from "@nirvana/wire";
import { ASKING, CANCELLED, COMMIT, COMPLETED, FAILED, USAGE, checkpoint, only, refused, startPlane, workspaceOf } from "../src/plane.ts";

const PR = pullRequestUrl("https://forge.test/pr/1");

test("a publishing job stays so when its lease expires, and its holder can go on", async () => {
  const { create, join, jobOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimAndPublish();
  // Its lease is active, so nobody else gets it.
  expect(await worker.claim()).toEqual([]);
  await expiry({ expires_at: (await worker.renew(grant)).expires_at ?? grant.expires_at });
  expect((await jobOf(job)).status).toBe("publishing");
  await refused(worker.finish(grant, COMPLETED), -32002);
  expect(await worker.claim({ execution_ids: [grant.execution_id] })).toEqual([]);
  expect(await worker.renew(grant)).toMatchObject({ status: "active" });
  await worker.finish(grant, COMPLETED);
  expect((await jobOf(job)).status).toBe("completed");
});

test("a replacement gets the publication, and owns its result, even after another replacement was lost", async () => {
  const { admin, create, join, jobOf, executionsOf, expiry, upload, expectCheckpoint } = await startPlane({ leaseTtlSeconds: 1 });
  const [author, lost, last] = [await join(), await join(), await join()];
  const job = await create();
  const work = await author.claimOne();
  const archive = await checkpoint("session-1");
  await author.start(work);
  await upload(work.checkpoint_upload, archive);
  await author.publish(work);
  const { branch } = workspaceOf(work.execution_id);
  const session = { agent: "claude", agent_session_id: `session-${work.execution_id}` };

  let previous = work;
  for (const worker of [lost, last]) {
    await expiry({ expires_at: previous.expires_at });
    const grant = await worker.claimOne();
    expect(grant).toMatchObject({ job: { id: job, status: "publishing" }, publishing: { work_execution_id: work.execution_id, branch } });
    expect(grant.resume).toBeUndefined();
    const renewed = await worker.renew(grant);
    for (const download of [grant.publishing?.checkpoint_download, renewed.checkpoint_download]) {
      expectCheckpoint(download, archive);
    }
    previous = grant;
  }
  expect(await author.renew(work)).toEqual({ lease_id: work.lease_id, status: "stale" });

  // The work is done: a replacement neither starts nor publishes, and the job is not cancelled.
  await refused(last.start(previous), -32004);
  await refused(last.publish(previous), -32004);
  await refused(last.finish(previous, CANCELLED), -32004);
  expect((await admin.call("job_cancel", { job_id: job })).status).toBe("publishing");
  await last.finish(previous, { ...COMPLETED, commit: COMMIT, pr: PR });

  expect((await jobOf(job)).status).toBe("completed");
  const executions = await executionsOf(job);
  expect(executions.map(({ id }) => id).toSorted()).toEqual(executions.map(({ id }) => id));
  const [first, second, third] = executions;
  expect(first).toMatchObject({ id: work.execution_id, ...session, branch: null, commit: null, pr: null, result: null });
  expect(second).toMatchObject({ worker_id: lost.id, agent: null, publishing_at: null, result: null });
  expect(third).toMatchObject({
    id: previous.execution_id,
    agent: null,
    workspace: null,
    publishing_at: null,
    branch,
    commit: COMMIT,
    pr: PR,
  });
  expect(third?.result).toEqual({ ...session, job, reason: "completed", summary: "It is done", usage: USAGE, commit: COMMIT, pr: PR });
});

test("a question that a replacement reports belongs to the execution that asked", async () => {
  const { admin, create, join, executionsOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const [author, replacement] = [await join(), await join()];
  const job = await create();
  const work = await author.claimAndPublish("question");
  await expiry(work);
  const grant = await replacement.claimOne();
  await replacement.finish(grant, ASKING);
  const [, settled] = await executionsOf(job);
  expect(settled?.result?.question).toEqual({ id: "question-1", text: "Which one?", commit: COMMIT, execution_id: work.execution_id });

  // The continuation reads the checkpoint of the author. When it is taken over itself, it is a publication and no resume.
  await admin.call("question_reply", { job_id: job, text: "The first" });
  const continued = await author.claimAndPublish();
  expect(continued.resume).toMatchObject({ execution_id: work.execution_id, agent_session_id: `session-${work.execution_id}` });
  await expiry(continued);
  const recovery = await replacement.claimOne();
  expect(recovery.resume).toBeUndefined();
  expect(recovery.publishing?.work_execution_id).toBe(continued.execution_id);
});

test("a replacement that gives up fails the job, with the agent that did the work", async () => {
  const { create, join, executionsOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const [author, replacement] = [await join(), await join()];
  const job = await create();
  const work = await author.claimAndPublish();
  await expiry(work);
  await replacement.finish(await replacement.claimOne(), FAILED);
  const result = only((await executionsOf(job)).slice(1)).result;
  expect(result).toMatchObject({ reason: "failed", agent: "claude", agent_session_id: `session-${work.execution_id}` });
});

test("reviving a takeover refreshes the replacement's upload and the author's download", async () => {
  const { create, join, expiry, expectCheckpoint, upload, storage, now } = await startPlane({
    leaseTtlSeconds: 1,
    checkpointUrlTtlSeconds: 1,
  });
  const author = await join();
  const replacement = await join();
  await create();
  const work = await author.claimAndPublish();
  await expiry(work);
  const grant = await replacement.claimOne();
  if (!grant.publishing) throw new Error("no takeover");
  await expiry(grant);
  const old = grant.publishing.checkpoint_download;
  const renewed = await replacement.renew(grant);
  if (renewed.status !== "active" || !renewed.checkpoint_download) throw new Error("no renewed takeover");
  const { checkpoint_upload: put, checkpoint_download: get } = renewed;
  expect(put.url).not.toBe(grant.checkpoint_upload.url);
  expect(get.url).not.toBe(old.url);
  expect(storage.grants.get(put.url)?.execution).toBe(grant.execution_id);
  expect(storage.grants.get(get.url)?.execution).toBe(work.execution_id);
  for (const url of [put, get]) expect(Date.parse(url.expires_at)).toBe(now() + 1000);
  expect(await upload(put)).toBe(200);
  await expectCheckpoint(get, author.archives.get(work.execution_id));
  await replacement.finish(grant, COMPLETED);
});
