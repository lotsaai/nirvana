import { expect, test } from "bun:test";
import { MAIN, MESSAGE, hang, jobRuns, say, session, writes } from "../src/script.ts";
import { gate, branchIn, checkpointOf, eventsOf, useWorlds } from "../src/world.ts";

const startWorld = useWorlds();

test("a running job that is cancelled ends on its worker, and never gets to another", async () => {
  const world = await startWorld({ leaseTtlSeconds: 1 });
  const { admin, remote, forge, until, startWorker, create, statusIs, settled, get, expectGone } = world;
  const script = [jobRuns({ steps: [session(), say("Working"), writes("w.txt", "w")], end: hang })];
  const first = await startWorker({ script });
  const job = await create();
  await statusIs(job, "running");
  const second = await startWorker();
  const claims = first.network.callsOf("lease_acquire").length;
  await admin.call("job_cancel", { job_id: job });

  const { last } = await settled(job);
  expect(last).toMatchObject({ worker_id: first.id, publishing_at: null, commit: null, pr: null, result: { reason: "cancelled" } });
  const stored = await checkpointOf(first, last.id);
  expect(stored).toMatchObject({ result: null, bundle: { kind: "absent" } });
  expect(eventsOf(stored)).toEqual(expect.arrayContaining(["status", "message"]));
  await until("a claim with every slot", () =>
    first.network
      .callsOf("lease_acquire")
      .slice(claims)
      .some(({ params }) => params.slots === 5 && params.execution_ids.length === 0)
      ? true
      : null,
  );
  expect(first.network.callsOf("job_publishing")).toEqual([]);
  expect(remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);

  // The other worker takes a later job. A claim goes by id, so it would have got the cancelled one before that.
  first.network.goOffline();
  expect((await settled(await create())).last).toMatchObject({ worker_id: second.id, result: { reason: "completed" } });
  const { job: ended, executions } = await get(job);
  expect(ended.status).toBe("cancelled");
  expect(executions).toHaveLength(1);
  expect(second.machine.jobRunsOf(last.id)).toEqual([]);
  await expectGone(...executions.map(({ id }) => id));
});

test("a job that is cancelled when it is being published is completed by its worker", async () => {
  const { admin, remote, forge, startWorker, create, statusIs, settled, expectGone } = await startWorld();
  const first = await startWorker({ httpTimeoutMs: 10_000 });
  const release = Promise.withResolvers<null>();
  first.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const job = await create();
  await statusIs(job, "publishing");
  await startWorker();
  expect(await admin.call("job_cancel", { job_id: job })).toEqual({ job_id: job, status: "publishing" });
  expect(remote.branches()).toEqual([MAIN]);
  release.resolve(null);

  const { job: ended, last, executions } = await settled(job);
  expect(ended.status).toBe("completed");
  expect(executions).toHaveLength(1);
  expect(last).toMatchObject({ worker_id: first.id, result: { reason: "completed", summary: MESSAGE } });
  if (!last.pr) throw new Error("expected a pull request");
  const commit = remote.tip(branchIn(last));
  expect(last.commit).toBe(commit);
  expect(forge.pullRequest(last.pr)).toMatchObject({ open: true, draft: false, body: MESSAGE, commit });
  await expectGone(...executions.map(({ id }) => id));
});

test.each(["agent running", "outcome recorded"] as const)(
  "losing a cancelling lease with %s permanently cancels it, even with an idle peer",
  async (stage) => {
    const { startWorker, create, statusIs, callOf, admin, settled, executionOf, expireLease, expectGone, remote, forge, get } =
      await startWorld({ leaseTtlSeconds: 1 });
    const pending = stage === "outcome recorded";
    const first = await startWorker({ httpTimeoutMs: 10000, ...(!pending && { script: [jobRuns({ steps: [session()], end: hang })] }) });
    const release = gate();
    if (pending) first.network.failNext("job_publishing", { kind: "hold_call", until: release.promise });
    const job = await create();
    await statusIs(job, "running");
    if (pending) await callOf(first, "job_publishing");
    const work = await executionOf(job);
    const peer = await startWorker();
    if (!pending) first.machine.failNext("environment.stop", { until: release.promise });
    expect((await admin.call("job_cancel", { job_id: job })).status).toBe("cancelling");
    await statusIs(job, "cancelling");
    first.network.goOffline();
    await expireLease(job);
    const { job: ended, last } = await settled(job);
    expect(ended.status).toBe("cancelled");
    expect(last).toMatchObject({ id: work.id, result: null, publishing_at: null });
    release.resolve(null);
    first.network.goOnline();
    await expectGone(work.id);
    expect(first.network.callsOf("lease_renew").at(-1)?.stale).toEqual([work.lease_id]);
    expect(first.network.callsOf("job_finished")).toEqual([]);
    expect(first.machine.countOf("repository.push")).toBe(0);
    expect(remote.branches()).toEqual([MAIN]);
    expect(forge.calls).toEqual([]);
    await callOf(peer, "lease_acquire", peer.network.callsOf("lease_acquire").length + 1);
    expect(peer.network.callsOf("lease_acquire").flatMap((c) => c.leases ?? [])).toEqual([]);
    expect((await get(job)).executions).toHaveLength(1);
  },
);
