import { expect, setDefaultTimeout, test } from "bun:test";
import { useCleanup } from "./helpers.ts";
import {
  branchIn,
  checkpointOf,
  eventsOf,
  expectGone,
  hang,
  jobRuns,
  MAIN,
  MESSAGE,
  say,
  session,
  startWorld,
  until,
  writes,
} from "./layer2-helpers.ts";

setDefaultTimeout(60_000);
const defer = useCleanup();
const DRIVERS = [
  ["jj", "worktree"],
  ["worktree", "jj"],
] as const;

test.each(DRIVERS)("a running job that is cancelled ends on its worker, and never gets to another (%s, %s)", async (one, other) => {
  const world = await startWorld(defer, { leaseTtlSeconds: 1 });
  const { run, admin, remote, forge, startWorker, startDirect, create, statusIs, settled, get } = world;
  const script = [jobRuns({ steps: [session(), say("Working"), writes("w.txt", "w"), { kind: "spawn_detached" }], end: hang })];
  const first = await startWorker({ workspaceDriver: one, script });
  const job = await create();
  await statusIs(job, "running");
  const second = await startDirect({ workspaceDriver: other });
  const claims = first.proxy.callsOf("lease_acquire").length;
  await admin.call("job_cancel", { job_id: job });

  const { last } = await settled(job);
  expect(last).toMatchObject({ worker_id: first.id, publishing_at: null, commit: null, pr: null, result: { reason: "cancelled" } });
  const stored = await checkpointOf(first, last.id);
  expect(stored).toMatchObject({ result: null, bundle: { kind: "absent" } });
  expect(eventsOf(stored)).toEqual(expect.arrayContaining(["status", "message"]));
  await until("a claim with every slot", () =>
    first.proxy
      .callsOf("lease_acquire")
      .slice(claims)
      .some(({ params }) => params.slots === 5 && params.execution_ids.length === 0)
      ? true
      : null,
  );
  expect(first.proxy.callsOf("job_publishing")).toEqual([]);
  expect(await remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);

  // The other worker takes a later job. A claim goes by id, so it would have got the cancelled one before that.
  await first.proxy.goOffline();
  expect((await settled(await create())).last).toMatchObject({ worker_id: second.id, result: { reason: "completed" } });
  const { job: ended, executions } = await get(job);
  expect(ended.status).toBe("cancelled");
  expect(executions).toHaveLength(1);
  expect(second.runsOf("job", last.id)).toEqual([]);
  await expectGone(run, executions);
});

test.each(DRIVERS)("a job that is cancelled when it is being published is completed by its worker (%s, %s)", async (one, other) => {
  const { run, admin, remote, forge, startWorker, startDirect, create, statusIs, settled } = await startWorld(defer);
  const first = await startWorker({ workspaceDriver: one, httpTimeoutMs: 10_000 });
  const release = Promise.withResolvers<null>();
  first.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const job = await create();
  await statusIs(job, "publishing");
  await startDirect({ workspaceDriver: other });
  expect(await admin.call("job_cancel", { job_id: job })).toEqual({ job_id: job, status: "publishing" });
  expect(await remote.branches()).toEqual([MAIN]);
  release.resolve(null);

  const { job: ended, last, executions } = await settled(job);
  expect(ended.status).toBe("completed");
  expect(executions).toHaveLength(1);
  expect(last).toMatchObject({ worker_id: first.id, result: { reason: "completed", summary: MESSAGE } });
  if (!last.pr) throw new Error("expected a pull request");
  const commit = await remote.tip(branchIn(last));
  expect(last.commit).toBe(commit);
  expect(await forge.pullRequest(last.pr)).toMatchObject({ open: true, draft: false, body: MESSAGE, commit });
  await expectGone(run, executions);
});
