import { expect, setDefaultTimeout, test } from "bun:test";
import { TAGS, useCleanup } from "./helpers.ts";
import { only } from "./layer1-helpers.ts";
import { branchIn, expectGone, MAIN, MESSAGE, SCRIPT, startWorld, textOf, until } from "./layer2-helpers.ts";

setDefaultTimeout(60_000);
const defer = useCleanup();

test("two workers with different drivers have a job each at the same time, and publish them", async () => {
  const world = await startWorld(defer, { notifyLimit: 5 });
  const { run, admin, remote, base, forge, startWorker, startDirect, create, statusIs, settled } = world;
  // Each has room for one job, and claims by itself only when it starts: what comes later has to be announced.
  const options = { capacity: 1, claimIntervalMs: 600_000 };
  const proxied = await startWorker({ ...options, workspaceDriver: "jj", httpTimeoutMs: 10_000 });
  const { proxy } = proxied;
  await until("the answer to the first claim", () => (proxy.callsOf("lease_acquire")[0]?.refusal === null ? true : null));
  // There was no job yet, so that claim got none, and nothing was announced.
  expect((await admin.call("job_list", {})).items).toEqual([]);
  expect(proxy.notifications).toEqual([]);
  // It keeps its job until the other worker has completed one.
  const release = Promise.withResolvers<null>();
  proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const one = await create();
  const announced = await proxy.waitForNotification("job_available");
  await statusIs(one, "publishing");
  // The announcement came after everything that the worker had sent when it started, and the claim of the job after that.
  expect(proxy.notifications).toEqual([announced]);
  expect(proxy.calls.slice(0, announced.callsBefore).map(({ method }) => method)).toEqual(["worker_subscribe", "lease_acquire"]);
  const [claim, ...later] = proxy.calls.slice(announced.callsBefore).filter(({ method }) => method !== "lease_renew");
  expect(claim).toMatchObject({ method: "lease_acquire", refusal: null, params: { slots: 1, execution_ids: [] } });
  expect(later.map(({ method }) => method)).toEqual(["job_started", "job_publishing"]);
  const direct = await startDirect({ ...options, workspaceDriver: "worktree" });
  expect((await admin.call("worker_list", {})).items).toMatchObject([
    { id: proxied.id, active: true, jobs: [one] },
    { id: direct.id, active: true, jobs: [] },
  ]);
  const other = await settled(await create());
  await statusIs(one, "publishing");
  release.resolve(null);

  const ended = [await settled(one), other];
  expect(ended.map(({ last }) => last.worker_id)).toEqual([proxied.id, direct.id]);
  for (const { job, executions, last } of ended) {
    expect(job.status).toBe("completed");
    expect(executions).toHaveLength(1);
    expect(last.workspace?.driver).toBe(last.worker_id === proxied.id ? "jj" : "worktree");
    const branch = branchIn(last);
    const commit = only((await remote.commits(branch)).filter(({ id }) => id !== base));
    expect(commit).toMatchObject({
      parents: [base],
      author: "Verification Worker <worker@example.test>",
      executions: [last.id],
      message: `${MESSAGE}\n\nNirvana-Execution: ${last.id}\n`,
    });
    expect(textOf(await remote.readFile(branch, "work.txt"))).toBe("work\n");
    if (!last.pr) throw new Error("expected a pull request");
    expect(last).toMatchObject({ branch, commit: commit.id, result: { reason: "completed", summary: MESSAGE, pr: last.pr } });
    expect(await forge.pullRequest(last.pr)).toMatchObject({
      open: true,
      draft: false,
      branch,
      base: MAIN,
      body: MESSAGE,
      commit: commit.id,
    });
    await expectGone(run, executions);
  }
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_create_pr"]);
  expect(await remote.branches()).toHaveLength(3);
});

test("a job goes to a worker that has the agent it requires, and waits when there is none", async () => {
  const { startWorker, startDirect, create, get, settled } = await startWorld(defer);
  const claude = await startWorker({ workspaceDriver: "jj", tags: { ...TAGS, agents: ["claude"] }, script: SCRIPT });
  const pi = await startDirect({ workspaceDriver: "worktree", tags: { ...TAGS, agents: ["pi"] }, script: SCRIPT });
  const requiring = (agent: string) => create(undefined, { required_tags: { agents: [agent] } });
  const unmatched = await requiring("codex");
  const jobs = [
    [await requiring("pi"), "pi", pi.id],
    [await requiring("claude"), "claude", claude.id],
    [await requiring("pi"), "pi", pi.id],
    [await requiring("claude"), "claude", claude.id],
  ] as const;
  for (const [job, agent, worker_id] of jobs) {
    const { executions, last } = await settled(job);
    expect(executions).toHaveLength(1);
    expect(last).toMatchObject({ worker_id, agent, result: { reason: "completed", agent } });
  }
  expect(await get(unmatched)).toMatchObject({ job: { status: "queued" }, executions: [] });
});
