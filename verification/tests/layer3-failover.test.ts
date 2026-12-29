import { expect, setDefaultTimeout, test } from "bun:test";
import { type WatchedProcess } from "../src/index.ts";
import { TAGS, useCleanup } from "./helpers.ts";
import {
  branchIn,
  done,
  expectCleaned,
  expectGone,
  hang,
  jobRuns,
  leftBehind,
  MESSAGE,
  methodsOf,
  PUBLISH,
  publisherRuns,
  session,
  startWorld,
  textOf,
  until,
  writes,
} from "./layer2-helpers.ts";

setDefaultTimeout(60_000);
const defer = useCleanup();
const DRIVERS = [
  ["jj", "worktree"],
  ["worktree", "jj"],
] as const;
const LOSSES = ["is cut off", "is killed"] as const;
/** Only the first worker has it, so that a job can be meant for that one. */
const GPU = "first";
const living = async (processes: readonly WatchedProcess[]): Promise<WatchedProcess[]> =>
  (await Promise.all(processes.map(async (process) => ((await process.isAlive()) ? [process] : [])))).flat();

test.each(LOSSES.flatMap((loss) => DRIVERS.map(([one, other]) => [loss, one, other] as const)))(
  "a worker that %s while its agent works loses the job to another one, and then takes up fresh work (%s to %s)",
  async (loss, one, other) => {
    const world = await startWorld(defer, { leaseTtlSeconds: 1 });
    const { run, remote, forge, startWorker, startDirect, create, statusIs, executionOf, settled } = world;
    // The agent of the lost job hangs for good. That of the fresh one is found to hang, and is resumed.
    const stuck = {
      steps: [
        session("first"),
        writes("lost.txt", "lost\n"),
        { kind: "spawn_detached" },
        { kind: "spawn_unmarked" },
        { kind: "spawn_stripped" },
      ],
      end: hang,
    } as const;
    const first = await startWorker({
      workspaceDriver: one,
      tags: { ...TAGS, gpu: GPU },
      script: [jobRuns(stuck, { steps: [writes("fresh.txt", "fresh\n")], end: done() }), publisherRuns(PUBLISH)],
    });
    const job = await create();
    await statusIs(job, "running");
    const lost = await executionOf(job);
    const strays = await until("the processes of the agent", () => (leftBehind(run).length === 3 ? leftBehind(run) : null));
    // One of them does not name its execution.
    expect(strays.map(({ executionId }) => executionId)).toEqual([lost.id, null, lost.id]);
    const second = await startDirect({ workspaceDriver: other });

    if (loss === "is killed") await first.daemon.kill();
    else await first.proxy.goOffline();
    const { last, executions } = await settled(job);
    expect(executions.map(({ worker_id }) => worker_id)).toEqual([first.id, second.id]);
    expect(executions[0]).toMatchObject({ id: lost.id, result: null, publishing_at: null, commit: null, pr: null });
    expect(last).toMatchObject({
      agent_session_id: "session-1",
      workspace: { driver: other },
      result: { reason: "completed", summary: MESSAGE },
    });
    // It starts from the base again, and not from what the lost agent has left.
    expect(second.runsOf("job", last.id)).toMatchObject([{ mode: "start" }]);
    expect(textOf(await remote.readFile(branchIn(last), "work.txt"))).toBe("work\n");
    expect(await remote.readFile(branchIn(last), "lost.txt")).toBeNull();
    // Nobody has told a worker that was cut off yet. Nothing outlives one that was killed.
    expect(await living(strays)).toEqual(loss === "is killed" ? [] : strays);

    if (loss === "is killed") await first.daemon.restart();
    else first.proxy.goOnline();
    const renewal = await until(
      "the answer to the renewal",
      () => first.proxy.callsOf("lease_renew").find(({ connection, stale }) => connection === 2 && stale !== undefined) ?? null,
    );
    expect(renewal.params.lease_ids).toEqual([lost.lease_id]);
    expect(renewal.stale).toEqual([lost.lease_id]);
    expect(methodsOf(first, 2).slice(0, 2)).toEqual(["worker_subscribe", "lease_renew"]);
    await expectCleaned(run, first, lost.id);
    await until("the end of the processes that it started", async () => ((await living(strays)).length > 0 ? null : true));

    const fresh = await settled(await create(undefined, { idle_timeout: 1, required_tags: { gpu: [GPU] } }));
    expect(fresh.executions).toHaveLength(1);
    expect(fresh.last).toMatchObject({ worker_id: first.id, result: { reason: "completed", summary: MESSAGE } });
    expect(textOf(await remote.readFile(branchIn(fresh.last), "fresh.txt"))).toBe("fresh\n");
    const reports = [
      ...first.proxy.callsOf("job_started"),
      ...first.proxy.callsOf("job_publishing"),
      ...first.proxy.callsOf("job_finished"),
    ];
    const ofLost = reports.filter(({ params }) => params.execution_id === lost.id);
    expect(ofLost.map(({ method, connection }) => [method, connection])).toEqual([["job_started", 1]]);
    expect(first.runsOf("job", lost.id)).toHaveLength(1);
    expect(first.proxy.transfers.map(({ execution }) => execution)).toEqual([fresh.last.id]);

    // One branch and one pull request for each job, and none for the lost execution.
    expect(await remote.branches()).toHaveLength(3);
    expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_create_pr"]);
    await expectGone(run, [...executions, ...fresh.executions]);
    expect(await run.watch.alive()).toEqual([]);
  },
);
