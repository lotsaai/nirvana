import { expect, test } from "bun:test";
import { pullRequestUrl } from "@nirvana/wire";
import type { JobPublishingParams, WorkerResultInputWire } from "@nirvana/wire";
import { ASKING, CANCELLED, COMMIT, COMPLETED, FAILED, JOB, REPO, USAGE, refused, startPlane, workspaceOf } from "../src/plane.ts";

const PR = pullRequestUrl("https://forge.test/pr/1");

test("a job runs from its claim to its result", async () => {
  const { create, join, jobOf, executionsOf, upload } = await startPlane();
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  expect(await worker.start(grant)).toEqual({ status: "ok" });
  expect((await jobOf(job)).status).toBe("running");
  await upload(grant.checkpoint_upload);
  expect(await worker.publish(grant)).toEqual({});
  expect((await jobOf(job)).status).toBe("publishing");
  expect(await worker.finish(grant, { ...COMPLETED, commit: COMMIT, pr: PR })).toEqual({});
  expect((await jobOf(job)).status).toBe("completed");

  const workspace = workspaceOf(grant.execution_id);
  const session = { agent: "claude", agent_session_id: `session-${grant.execution_id}` };
  const [execution] = await executionsOf(job);
  expect(execution).toMatchObject({ ...session, workspace, branch: workspace.branch, commit: COMMIT, pr: PR });
  expect(execution?.publishing_at).not.toBeNull();
  expect(execution?.result).toEqual({ ...session, job, reason: "completed", summary: "It is done", usage: USAGE, commit: COMMIT, pr: PR });
});

test("without a push the result has no commit, and has the target PR when there is one", async () => {
  const { create, join, executionsOf } = await startPlane();
  const worker = await join();
  for (const [params, pr] of [
    [JOB, null],
    [{ title: "", prompt: "p", repo: REPO, target_pr: PR }, PR],
  ] as const) {
    const job = await create(params);
    await worker.finish(await worker.claimAndPublish(), COMPLETED);
    const [execution] = await executionsOf(job);
    expect(execution).toMatchObject({ branch: null, commit: null, pr });
    expect(execution?.result?.pr ?? null).toBe(pr);
    expect(execution?.result).not.toHaveProperty("commit");
  }
});

test("a job can fail in every state, and names the agent that is known", async () => {
  const { create, join, jobOf, executionsOf } = await startPlane();
  const worker = await join();
  const accepting = { ...JOB, required_tags: { agents: ["claude"] } };
  const early = await create(accepting);
  const leased = await worker.claimOne();
  await refused(worker.finish(leased, { ...FAILED, agent: "pi" }), -32602);
  await worker.finish(leased, { ...FAILED, agent: "claude" });
  const nameless = await create();
  await worker.finish(await worker.claimOne(), FAILED);
  const running = await create();
  const grant = await worker.claimOne();
  await worker.start(grant);
  await worker.finish(grant, FAILED);
  const publishing = await create();
  await worker.finish(await worker.claimAndPublish(), FAILED);

  const agents = [];
  for (const job of [early, nameless, running, publishing]) {
    expect((await jobOf(job)).status).toBe("failed");
    const [execution] = await executionsOf(job);
    agents.push(execution?.result?.agent);
  }
  expect(agents).toEqual(["claude", null, "claude", "claude"]);
});

for (const outcome of [FAILED, CANCELLED]) {
  test(`${outcome.reason} accepts an allowed agent only before job_started`, async () => {
    const { admin, join, create, executionsOf } = await startPlane();
    const worker = await join();
    for (const started of [false, true]) {
      const job = await create({ ...JOB, required_tags: { agents: ["claude"] } });
      const grant = await worker.claimOne();
      if (started) await worker.start(grant);
      if (outcome.reason === "cancelled") await admin.call("job_cancel", { job_id: job });
      await refused(worker.finish(grant, { ...outcome, agent: "pi" }), -32602);
      const named = { ...outcome, agent: "claude" };
      if (started) await refused(worker.finish(grant, named), -32602);
      await worker.finish(grant, started ? outcome : named);
      expect((await executionsOf(job))[0]?.result).toMatchObject({
        reason: outcome.reason,
        agent: "claude",
        agent_session_id: started ? `session-${grant.execution_id}` : null,
      });
    }
  });
}

test("a repeated report is answered again for its key only, also while the job goes on", async () => {
  const { admin, create, join, jobOf, upload, newKey } = await startPlane();
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  const [started, published, finished] = [newKey(), newKey(), newKey()];
  await worker.start(grant, started);
  expect(await worker.start(grant, started)).toEqual({ status: "ok" });
  await refused(worker.start(grant), -32602);
  await upload(grant.checkpoint_upload);
  await worker.publish(grant, published);
  expect(await worker.publish(grant, published)).toEqual({});
  await refused(worker.publish(grant), -32602);
  expect(await worker.start(grant, started)).toEqual({ status: "ok" });
  await refused(worker.start(grant), -32602);
  // A job that is publishing is not cancelled.
  expect(await admin.call("job_cancel", { job_id: job })).toEqual({ job_id: job, status: "publishing" });

  await worker.finish(grant, COMPLETED, finished);
  expect(await worker.finish(grant, COMPLETED, finished)).toEqual({});
  // Only the key counts, not the content.
  expect(await worker.finish(grant, { ...FAILED, commit: COMMIT }, finished)).toEqual({});
  await refused(worker.finish(grant, COMPLETED), -32602);
  await refused(worker.start(grant, started), -32001);
  await refused(worker.publish(grant, published), -32001);
  expect(await worker.renew(grant)).toEqual({ lease_id: grant.lease_id, status: "stale" });
  expect((await jobOf(job)).status).toBe("completed");
});

test("a report is refused when the state of the job rules it out", async () => {
  const { create, join, jobOf, upload, startOf } = await startPlane();
  const worker = await join();
  const job = await create({ ...JOB, required_tags: { agents: ["claude"] } });
  const grant = await worker.claimOne();
  const settling = [COMPLETED, ASKING, CANCELLED];
  // Without a start there is nothing to publish, not even with a checkpoint.
  await upload(grant.checkpoint_upload);
  await refused(worker.publish(grant), -32004);
  for (const result of settling) await refused(worker.finish(grant, result), -32004);
  // Also when the members do not fit the reason either.
  await refused(worker.finish(grant, { ...COMPLETED, commit: COMMIT }), -32004);
  await refused(worker.socket.call("job_started", { ...startOf(grant), agent: "pi" }), -32602);
  expect((await jobOf(job)).status).toBe("leased");
  await worker.start(grant);
  for (const result of settling) await refused(worker.finish(grant, result), -32004);
  await worker.publish(grant);
  await refused(worker.finish(grant, CANCELLED), -32004);
  expect((await jobOf(job)).status).toBe("publishing");
});

test("a result whose members contradict its reason or the PR is refused, and settles nothing", async () => {
  const { create, join, jobOf, executionsOf, newKey } = await startPlane();
  const worker = await join();
  const target_pr = pullRequestUrl("https://forge.test/Install/Org/Repo/pull/7/?tab=files#review");
  const job = await create({ title: "", prompt: "p", repo: REPO, target_pr });
  const grant = await worker.claimAndPublish();
  const { question } = ASKING;
  if (!question) throw new Error("expected a question");
  const contradictions: WorkerResultInputWire[] = [
    { ...COMPLETED, commit: COMMIT },
    { ...ASKING, commit: COMMIT },
    { ...COMPLETED, question },
    { ...COMPLETED, agent: "claude" },
    { ...COMPLETED, reason: "input_required" },
    { ...FAILED, commit: COMMIT },
    { ...FAILED, pr: PR },
    { ...FAILED, question },
    { ...CANCELLED, pr: PR },
    { ...COMPLETED, commit: COMMIT, pr: pullRequestUrl("https://forge.test/Install/org/repo/pull/8") },
    { ...COMPLETED, commit: COMMIT, pr: pullRequestUrl("https://forge.test/install/org/repo/pull/7") },
  ];
  const key = newKey();
  for (const result of contradictions) await refused(worker.finish(grant, result, key), -32602);
  expect((await jobOf(job)).status).toBe("publishing");
  // A refused finish is not recorded, so its key is still new.
  const equivalent = pullRequestUrl("https://FORGE.test:443/Install/org/repo/pull/7");
  expect(await worker.finish(grant, { ...COMPLETED, commit: COMMIT, pr: equivalent }, key)).toEqual({});
  expect((await executionsOf(job))[0]).toMatchObject({ pr: target_pr, result: { reason: "completed", pr: target_pr } });
});

test("a result cannot name the PR of another job that has not ended", async () => {
  const { admin, create, join } = await startPlane();
  const worker = await join();
  await create({ ...JOB, priority: 100 });
  const grant = await worker.claimAndPublish();
  const other = await create({ title: "", prompt: "p", repo: REPO, target_pr: PR });
  await refused(worker.finish(grant, { ...COMPLETED, commit: COMMIT, pr: PR }), -32602);
  await admin.call("job_cancel", { job_id: other });
  await worker.finish(grant, { ...COMPLETED, commit: COMMIT, pr: PR });
});

test("a report has to name an execution of the worker, and the lease of that execution", async () => {
  const { create, join, jobOf, newExecutionId, newLeaseId, idsOf, startOf } = await startPlane();
  const worker = await join();
  const jobs = [await create(), await create()];
  const [one, two] = await worker.claim();
  if (!one || !two) throw new Error("expected two leases");
  const stranger = await join();
  await refused(stranger.start(one), -32005);
  await refused(stranger.finish(one, FAILED), -32005);
  for (const ids of [
    { ...idsOf(one), lease_id: two.lease_id },
    { ...idsOf(one), lease_id: newLeaseId() },
    { ...idsOf(one), execution_id: newExecutionId() },
  ]) {
    await refused(worker.socket.call("job_publishing", ids), -32005);
    await refused(worker.socket.call("job_finished", { ...ids, result: FAILED }), -32005);
    await refused(worker.socket.call("job_started", { ...startOf(one), ...ids }), -32005);
  }
  for (const job of jobs) expect((await jobOf(job)).status).toBe("leased");
});

/** Breaks the schema of the method, so Check 1 refuses it. */
const malformedFinish = (ids: JobPublishingParams) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "job_finished", params: { ...ids, result: { reason: "done" } } });

test("the structure of a finish is checked before the connection, the owner and the answer to a repeated finish", async () => {
  const { connect, create, join, jobOf, newKey, idsOf } = await startPlane();
  const worker = await join();
  const stranger = await join();
  const job = await create();
  const grant = await worker.claimOne();
  const malformed = { refusal: { code: -32602 } };
  const unregistered = await connect(worker.token);
  expect(await unregistered.raw("job_finished", malformedFinish(idsOf(grant)))).toMatchObject(malformed);
  await refused(unregistered.call("job_finished", { ...idsOf(grant), result: FAILED }), -32003);
  expect(await stranger.socket.raw("job_finished", malformedFinish(idsOf(grant)))).toMatchObject(malformed);

  const key = newKey();
  await worker.finish(grant, FAILED, key);
  expect(await worker.socket.raw("job_finished", malformedFinish(idsOf(grant, key)))).toMatchObject(malformed);
  expect(await worker.finish(grant, FAILED, key)).toEqual({});
  expect((await jobOf(job)).status).toBe("failed");
});

test("the connection and the owner are checked before the members that do not fit the reason", async () => {
  const { connect, create, join, idsOf } = await startPlane();
  const worker = await join();
  const stranger = await join();
  await create();
  const grant = await worker.claimAndPublish();
  const contradiction = { ...COMPLETED, commit: COMMIT };
  const unregistered = await connect(worker.token);
  await refused(unregistered.call("job_finished", { ...idsOf(grant), result: contradiction }), -32003);
  await refused(stranger.finish(grant, contradiction), -32005);
  await refused(worker.finish(grant, contradiction), -32602);
});

test("a report that Check 1 refuses does not extend the lease", async () => {
  const { create, join, jobOf, expiry, reach, idsOf } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  // The last instant of the lease. An extension by the report would outlast it.
  await reach(Date.parse(grant.expires_at) - 1);
  expect(await worker.socket.raw("job_finished", malformedFinish(idsOf(grant)))).toMatchObject({ refusal: { code: -32602 } });
  await expiry(grant);
  await refused(worker.start(grant), -32002);
  expect((await jobOf(job)).status).toBe("queued");
});

// That such a refusal itself expires nothing cannot be seen from here, because every request that shows the job applies
// the expiry. The tests of nirvanad look at it from inside.
test("the refusals of Checks 1 to 3 stay the same on a cancelling job whose lease is due", async () => {
  const { admin, connect, create, join, jobOf, expiry, idsOf } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const stranger = await join();
  const unregistered = await connect(worker.token);
  const job = await create();
  const grant = await worker.claimOne();
  await admin.call("job_cancel", { job_id: job });
  await expiry(grant);
  expect(await worker.socket.raw("job_finished", malformedFinish(idsOf(grant)))).toMatchObject({ refusal: { code: -32602 } });
  await refused(unregistered.call("job_finished", { ...idsOf(grant), result: CANCELLED }), -32003);
  await refused(stranger.finish(grant, CANCELLED), -32005);
  await refused(worker.finish(grant, CANCELLED), -32001);
  expect((await jobOf(job)).status).toBe("cancelled");
});

test("a batch is renewed as a whole or not at all", async () => {
  const { create, join, expiry, reach, newLeaseId } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const other = await join();
  await create();
  await create();
  const own = await worker.claim({ slots: 1 });
  const foreign = await other.claim();
  const [mine, theirs] = [own, foreign].map((grants) => grants.map(({ lease_id }) => lease_id));
  const ids = mine ?? [];
  for (const { expires_at } of own) await reach(Date.parse(expires_at) - 1);
  for (const lease_ids of [
    [...ids, ...(theirs ?? [])],
    [...ids, newLeaseId()],
  ]) {
    await refused(worker.socket.call("lease_renew", { lease_ids }), -32005);
  }
  for (const lease_ids of [[], [...ids, ...ids]]) {
    const text = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "lease_renew", params: { lease_ids } });
    expect(await worker.socket.raw("lease_renew", text)).toMatchObject({ refusal: { code: -32602 } });
  }
  // None of these has extended the lease: it still ends when the claim said.
  for (const grant of own) {
    await expiry(grant);
    await refused(worker.start(grant), -32002);
  }
});

test("each lease of a batch is answered for itself, in the order of the request", async () => {
  const { admin, create, join, upload, time, now, executionsOf } = await startPlane();
  const worker = await join();
  for (let index = 0; index < 3; index += 1) await create();
  const [stale, cancelling, active] = await worker.claim();
  if (!stale || !cancelling || !active) throw new Error("expected three leases");
  await worker.finish(stale, FAILED);
  await admin.call("job_cancel", { job_id: cancelling.job.id });
  const grants = [active, stale, cancelling];
  await time.advance(123);
  const { leases } = await worker.socket.call("lease_renew", { lease_ids: grants.map(({ lease_id }) => lease_id) });
  expect(leases.map(({ lease_id, status }) => [lease_id, status])).toEqual([
    [active.lease_id, "active"],
    [stale.lease_id, "stale"],
    [cancelling.lease_id, "cancelling"],
  ]);
  for (const lease of leases) {
    expect(lease.checkpoint_download).toBeUndefined();
    if (lease.status === "stale") {
      expect(lease).toEqual({ lease_id: stale.lease_id, status: "stale" });
      continue;
    }
    if (!lease.checkpoint_upload || !lease.expires_at) throw new Error("missing renewed grant");
    expect(Date.parse(lease.expires_at)).toBe(now() + 30_000);
    expect(await upload(lease.checkpoint_upload)).toBe(200);
    const grant = lease.status === "active" ? active : cancelling;
    expect(Date.parse((await executionsOf(grant.job.id))[0]?.last_activity_at ?? "")).toBe(now());
  }
});

test("every request with an active lease extends it, also when it is refused at Check 7", async () => {
  const leaseTtlSeconds = 1;
  const { create, join, jobOf, executionsOf, reach, now } = await startPlane({ leaseTtlSeconds });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  let expiresAt = Date.parse(grant.expires_at);
  for (let times = 0; times < 4; times += 1) {
    await reach(expiresAt - 1);
    await refused(worker.finish(grant, times % 2 === 0 ? COMPLETED : { ...FAILED, commit: COMMIT }), times % 2 === 0 ? -32004 : -32602);
    expiresAt = now() + leaseTtlSeconds * 1000;
    expect(Date.parse((await executionsOf(job))[0]?.last_activity_at ?? "")).toBe(now());
  }
  const [execution] = await executionsOf(job);
  expect(Date.parse(execution?.last_activity_at ?? "")).toBe(now());
  expect((await jobOf(job)).status).toBe("leased");
  await reach(expiresAt);
  expect((await jobOf(job)).status).toBe("queued");
});

test("an expired lease refuses every report, until a renewal restores the job as it was", async () => {
  const { create, join, jobOf, summaryOf, executionsOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  await expiry(grant);
  expect((await jobOf(job)).status).toBe("queued");
  expect((await summaryOf(worker)).jobs).toEqual([]);
  await refused(worker.start(grant), -32002);
  await refused(worker.publish(grant), -32002);
  // The expiry comes before the content of the result.
  await refused(worker.finish(grant, { ...FAILED, commit: COMMIT }), -32002);
  expect((await jobOf(job)).status).toBe("queued");

  expect(await worker.renew(grant)).toMatchObject({ status: "active" });
  expect((await jobOf(job)).status).toBe("leased");
  await worker.start(grant);
  const renewed = await worker.renew(grant);
  expect(renewed.status).toBe("active");
  if (!renewed.expires_at || !renewed.checkpoint_upload) throw new Error("missing renewed grant");
  await expiry({ expires_at: renewed.expires_at });
  expect((await jobOf(job)).status).toBe("queued");
  expect(await worker.renew(grant)).toMatchObject({ status: "active" });
  expect((await jobOf(job)).status).toBe("running");
  expect(await executionsOf(job)).toHaveLength(1);
});

test("a job that is claimed again belongs to the new holder only", async () => {
  const { admin, create, join, jobOf, executionsOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const former = await join();
  const holder = await join();
  const job = await create();
  const first = await former.claimOne();
  await former.start(first);
  await expiry(first);
  await refused(admin.call("job_delete", { job_id: job }), -32011);
  const second = await holder.claimOne();
  // Its work was not published, so it starts over.
  expect(second).toMatchObject({ job: { id: job, status: "leased" } });
  expect(second.publishing).toBeUndefined();
  expect(await former.renew(first)).toEqual({ lease_id: first.lease_id, status: "stale" });
  await refused(former.publish(first), -32001);
  await refused(former.finish(first, FAILED), -32001);
  await holder.finish(second, FAILED);
  expect((await jobOf(job)).status).toBe("failed");
  const executions = await executionsOf(job);
  expect(executions.map(({ id, result }) => [id, result?.reason ?? null])).toEqual([
    [first.execution_id, null],
    [second.execution_id, "failed"],
  ]);
});

test("a cancelled job ends with the result of its worker", async () => {
  const { admin, create, join, jobOf, upload, newKey } = await startPlane();
  const worker = await join();
  const cancel = async () => {
    const job = await create();
    const grant = await worker.claimOne();
    expect(await admin.call("job_cancel", { job_id: job })).toEqual({ job_id: job, status: "cancelling" });
    return { job, grant };
  };

  const before = await cancel();
  await refused(worker.finish(before.grant, COMPLETED), -32004);
  await worker.finish(before.grant, CANCELLED);
  expect((await jobOf(before.job)).status).toBe("cancelled");

  const failing = await cancel();
  await worker.finish(failing.grant, FAILED);
  expect((await jobOf(failing.job)).status).toBe("failed");

  // The agent had ended before the cancel arrived, so its work counts.
  const { job, grant } = await cancel();
  const key = newKey();
  await refused(worker.publish(grant), -32004);
  for (let times = 0; times < 2; times += 1) expect(await worker.start(grant, key)).toEqual({ status: "cancelling" });
  await refused(worker.start(grant), -32602);
  expect((await jobOf(job)).status).toBe("cancelling");
  await refused(worker.publish(grant), -32004);
  await upload(grant.checkpoint_upload);
  await worker.publish(grant);
  await refused(worker.finish(grant, CANCELLED), -32004);
  await worker.finish(grant, COMPLETED);
  expect((await jobOf(job)).status).toBe("completed");
});

test("a renewal that comes too late does not revive a cancelling job", async () => {
  const { admin, create, join, jobOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  await admin.call("job_cancel", { job_id: job });
  await expiry(grant);
  // The first request after the expiry, so no other one has applied it.
  expect(await worker.renew(grant)).toEqual({ lease_id: grant.lease_id, status: "stale" });
  expect((await jobOf(job)).status).toBe("cancelled");
});

test("when the lease of a cancelling job expires, the job is cancelled for good", async () => {
  const { admin, create, join, jobOf, expiry } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const target = { title: "", prompt: "p", repo: REPO, target_pr: PR };
  const running = await create(target);
  const grant = await worker.claimOne();
  await worker.start(grant);
  await admin.call("job_cancel", { job_id: running });
  const renewed = await worker.renew(grant);
  expect(renewed.status).toBe("cancelling");
  if (!renewed.expires_at || !renewed.checkpoint_upload) throw new Error("missing renewed grant");
  await expiry({ expires_at: renewed.expires_at });
  // The first request after the expiry already sees that the PR is free.
  const queued = await create(target);
  expect((await jobOf(running)).status).toBe("cancelled");
  expect(await worker.renew(grant)).toEqual({ lease_id: grant.lease_id, status: "stale" });
  await refused(worker.finish(grant, CANCELLED), -32001);

  // A cancel of a job that waits for its next claim releases the expired lease.
  const lost = await worker.claimOne();
  expect(lost.job.id).toBe(queued);
  await expiry(lost);
  expect(await admin.call("job_cancel", { job_id: queued })).toEqual({ job_id: queued, status: "cancelled" });
  expect(await worker.renew(lost)).toEqual({ lease_id: lost.lease_id, status: "stale" });
  expect(await worker.claim()).toEqual([]);
});

test("Check 5 replays a finished key beyond expiry, rejects another and never changes the result", async () => {
  const { join, create, newKey, expiry, executionsOf, time } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const job = await create();
  const grant = await worker.claimOne();
  const key = newKey();
  await worker.finish(grant, FAILED, key);
  const before = await executionsOf(job);
  await expiry(grant);
  await time.advance(1);
  expect(await worker.finish(grant, CANCELLED, key)).toEqual({});
  await refused(worker.finish(grant, FAILED, newKey()), -32602);
  expect(await executionsOf(job)).toEqual(before);
  expect(await worker.renew(grant)).toEqual({ lease_id: grant.lease_id, status: "stale" });
});

test("Check 7 renewal survives a refused start, then an accepted start and publication each extend the active lease", async () => {
  const { join, create, startOf, upload, now, reach, executionsOf, jobOf } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const job = await create({ ...JOB, required_tags: { agents: ["claude"] } });
  const grant = await worker.claimOne();
  let due = Date.parse(grant.expires_at);
  const activity = async () => {
    const [execution] = await executionsOf(job);
    expect(Date.parse(execution?.last_activity_at ?? "")).toBe(now());
    due = now() + 1000;
  };
  await reach(due - 1);
  await refused(worker.socket.call("job_started", { ...startOf(grant), agent: "pi" }), -32602);
  expect((await jobOf(job)).status).toBe("leased");
  await activity();
  await reach(due - 1);
  await worker.start(grant);
  await activity();
  await upload(grant.checkpoint_upload);
  await reach(due - 1);
  await worker.publish(grant);
  await activity();
  await reach(due - 1);
  const other = await join();
  expect(await other.claim()).toEqual([]);
  await reach(due);
  expect((await other.claimOne()).publishing?.work_execution_id).toBe(grant.execution_id);
});

test("one batch revives an expired run, leaves a release stale and extends a cancelling lease", async () => {
  const { join, create, admin, time, now, jobOf, executionsOf } = await startPlane({ leaseTtlSeconds: 1 });
  const worker = await join();
  const running = await create();
  const expired = await worker.claimOne();
  await worker.start(expired);
  await time.advance(500);
  await create();
  const stale = await worker.claimOne();
  await worker.finish(stale, FAILED);
  const cancelling = await create();
  const live = await worker.claimOne();
  await admin.call("job_cancel", { job_id: cancelling });
  await time.advance(500);
  expect((await jobOf(running)).status).toBe("queued");
  const { leases } = await worker.socket.call("lease_renew", { lease_ids: [expired.lease_id, stale.lease_id, live.lease_id] });
  expect(leases.map((l) => [l.lease_id, l.status])).toEqual([
    [expired.lease_id, "active"],
    [stale.lease_id, "stale"],
    [live.lease_id, "cancelling"],
  ]);
  expect(leases[1]).toEqual({ lease_id: stale.lease_id, status: "stale" });
  for (const entry of [leases[0], leases[2]]) {
    if (!entry?.expires_at || !entry.checkpoint_upload) throw new Error("no renewed grant");
    expect(Date.parse(entry.expires_at)).toBe(now() + 1000);
  }
  expect((await jobOf(running)).status).toBe("running");
  expect((await jobOf(cancelling)).status).toBe("cancelling");
  for (const id of [running, cancelling]) expect(Date.parse((await executionsOf(id))[0]?.last_activity_at ?? "")).toBe(now());
});
