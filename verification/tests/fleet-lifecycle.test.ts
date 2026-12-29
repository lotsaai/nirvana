import { expect, test } from "bun:test";
import { only, TAGS } from "../src/plane.ts";
import { done, hang, jobRuns, session, MAIN, MESSAGE } from "../src/script.ts";
import { branchIn, gate, useWorlds } from "../src/world.ts";

const startWorld = useWorlds();

test("two workers have a job each at the same time, and publish them", async () => {
  const world = await startWorld({ notifyLimit: 5 });
  const { admin, remote, base, forge, until, startWorker, create, statusIs, settled, expectGone } = world;
  // Each has room for one job, and claims by itself only when it starts: what comes later has to be announced.
  const options = { capacity: 1, claimIntervalMs: 600_000 };
  const first = await startWorker({ ...options, httpTimeoutMs: 10_000 });
  const { network } = first;
  await until("the answer to the first claim", () => (network.callsOf("lease_acquire")[0]?.refusal === null ? true : null));
  // There was no job yet, so that claim got none, and nothing was announced.
  expect((await admin.call("job_list", {})).items).toEqual([]);
  expect(network.notifications).toEqual([]);
  // It keeps its job until the other worker has completed one.
  const release = gate();
  network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const one = await create();
  const announced = await until("the announcement", () => network.notifications[0] ?? null);
  await statusIs(one, "publishing");
  // The announcement came after everything that the worker had sent when it started, and the claim of the job after that.
  expect(network.notifications).toEqual([announced]);
  expect(announced.type).toBe("job_available");
  expect(network.calls.slice(0, announced.callsBefore).map(({ method }) => method)).toEqual(["worker_subscribe", "lease_acquire"]);
  const [claim, ...later] = network.calls.slice(announced.callsBefore).filter(({ method }) => method !== "lease_renew");
  expect(claim).toMatchObject({ method: "lease_acquire", refusal: null, params: { slots: 1, execution_ids: [] } });
  expect(later.map(({ method }) => method)).toEqual(["job_started", "job_publishing"]);
  const second = await startWorker(options);
  expect((await admin.call("worker_list", {})).items).toMatchObject([
    { id: first.id, active: true, jobs: [one] },
    { id: second.id, active: true, jobs: [] },
  ]);
  const other = await settled(await create());
  await statusIs(one, "publishing");
  release.resolve(null);

  const ended = [await settled(one), other];
  expect(ended.map(({ last }) => last.worker_id)).toEqual([first.id, second.id]);
  for (const { job, executions, last } of ended) {
    expect(job.status).toBe("completed");
    expect(executions).toHaveLength(1);
    const branch = branchIn(last);
    const commit = only(remote.history(branch).filter(({ id }) => id !== base));
    const message = `${MESSAGE}\n\nNirvana-Execution: ${last.id}\n`;
    expect(commit).toMatchObject({ parents: [base], executions: [last.id], message });
    expect(remote.readFile(branch, "work.txt")).toBe("work\n");
    if (!last.pr) throw new Error("expected a pull request");
    expect(last).toMatchObject({ branch, commit: commit.id, result: { reason: "completed", summary: MESSAGE, pr: last.pr } });
    const intended = { open: true, draft: false, branch, base: MAIN, body: MESSAGE, commit: commit.id };
    expect(forge.pullRequest(last.pr)).toMatchObject(intended);
    await expectGone(last.id);
  }
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_create_pr"]);
  expect(remote.branches()).toHaveLength(3);
});

test("a job goes to a worker that has the agent it requires, and waits when there is none", async () => {
  const { startWorker, create, get, settled } = await startWorld();
  const claude = await startWorker({ tags: { ...TAGS, agents: ["claude"] } });
  const pi = await startWorker({ tags: { ...TAGS, agents: ["pi"] } });
  const requiring = (agent: string) => create(undefined, { required_tags: { agents: [agent] } });
  const unmatched = await requiring("codex");
  const jobs = [
    [await requiring("pi"), "pi", pi],
    [await requiring("claude"), "claude", claude],
    [await requiring("pi"), "pi", pi],
    [await requiring("claude"), "claude", claude],
  ] as const;
  for (const [job, agent, worker] of jobs) {
    const { executions, last } = await settled(job);
    expect(executions).toHaveLength(1);
    expect(last).toMatchObject({ worker_id: worker.id, agent, result: { reason: "completed", agent } });
    expect(only(worker.machine.jobRunsOf(last.id)).agent).toBe(agent);
  }
  expect(await get(unmatched)).toMatchObject({ job: { status: "queued" }, executions: [] });
});

test.each(["heavy", "neutral", "light"] as const)(
  "a %s worker respects priority and role when a peer can take the remainder",
  async (role) => {
    const { startWorker, create, callOf, settled } = await startWorld();
    const first = await create(undefined, { weight: 1 });
    const heavy = await create(undefined, { weight: 3 });
    const next = await create(undefined, { weight: 1 });
    const urgent = await create(undefined, { priority: 90, weight: 2 });
    const release = gate();
    const script = [jobRuns({ steps: [session(), { kind: "wait" as const, until: release.promise }], end: done() })];
    const owner = await startWorker({ tags: { ...TAGS, role }, capacity: 5, script });
    const expected = role === "heavy" ? [urgent, heavy] : role === "neutral" ? [urgent, first] : [urgent, first, next];
    const claim = await callOf(owner, "lease_acquire");
    expect(claim.leases?.map((g) => g.job.id)).toEqual(expected);
    const peer = await startWorker({ capacity: 5, script });
    const rest = [first, heavy, next].filter((id) => !expected.includes(id));
    expect((await callOf(peer, "lease_acquire")).leases?.map((g) => g.job.id)).toEqual(rest);
    release.resolve(null);
    for (const job of [first, heavy, next, urgent]) {
      const { executions, last } = await settled(job);
      expect(executions).toHaveLength(1);
      expect(last).toMatchObject({ worker_id: expected.includes(job) ? owner.id : peer.id, result: { reason: "completed" } });
    }
  },
);

test("a held execution excludes its requeued job from the holder's claim but not from a peer's", async () => {
  const { startWorker, create, executionOf, statusIs, expireLease, settled, callOf, expectGone } = await startWorld({ leaseTtlSeconds: 1 });
  const first = await startWorker({ httpTimeoutMs: 10000, capacity: 3, script: [jobRuns({ steps: [session()], end: hang })] });
  const job = await create(undefined, { priority: 90, weight: 1 });
  await statusIs(job, "running");
  const old = await executionOf(job);
  const release = gate();
  first.network.failNext("lease_renew", { kind: "hold_call", until: release.promise });
  await expireLease(job);
  await statusIs(job, "queued");
  const claim = await callOf(first, "lease_acquire", first.network.callsOf("lease_acquire").length + 1);
  expect(claim.params).toMatchObject({ slots: 2, execution_ids: [old.id] });
  expect(claim.leases).toEqual([]);
  const peer = await startWorker();
  const { last, executions } = await settled(job);
  expect(executions.map((e) => e.worker_id)).toEqual([first.id, peer.id]);
  expect(last.result?.reason).toBe("completed");
  release.resolve(null);
  await expectGone(old.id);
  expect(first.network.callsOf("lease_renew").at(-1)?.stale).toEqual([old.lease_id]);
});
