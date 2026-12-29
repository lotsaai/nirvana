import { expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { TAGS, useCleanup } from "./helpers.ts";
import { only } from "./layer1-helpers.ts";
import { branchIn, checkpointOf, expectCleaned, expectGone, MAIN, MESSAGE, recordPushes, startWorld, until } from "./layer2-helpers.ts";

setDefaultTimeout(60_000);
const defer = useCleanup();
const NEVER = Promise.withResolvers<null>().promise;
const DRIVERS = [
  ["jj", "worktree"],
  ["worktree", "jj"],
] as const;
const LOSSES = ["cut off", "killed"] as const;
const STAGES = ["before its push", "after its push"] as const;
/** Only the first worker has it, so that a job can be meant for that one. */
const GPU = "first";

test.each(STAGES.flatMap((stage) => LOSSES.flatMap((loss) => DRIVERS.map(([one, other]) => [loss, stage, one, other] as const))))(
  "the work of a worker that is %s %s is published by another one, as it is (%s to %s)",
  async (loss, stage, one, other) => {
    const world = await startWorld(defer, { leaseTtlSeconds: 1 });
    const { run, remote, base, forge, startWorker, startDirect, create, statusIs, executionOf, settled } = world;
    const isPushed = stage === "after its push";
    const [ofFirst, ofSecond] = [await recordPushes(join(run.dir, "first")), await recordPushes(join(run.dir, "second"))];
    const first = await startWorker({
      workspaceDriver: one,
      tags: { ...TAGS, agents: ["pi"], gpu: GPU },
      gitConfig: ofFirst.gitConfig,
      // Neither a retry of the call nor one of the pull request may come before the worker is lost.
      httpTimeoutMs: 10_000,
      retryDelayMs: 2000,
    });
    if (isPushed) forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
    else first.proxy.failNext("job_publishing", { kind: "hold_response", until: NEVER });
    const job = await create(undefined, { required_tags: { agents: ["pi"] } });
    await statusIs(job, "publishing");
    if (isPushed) await until("the pull request", () => (forge.calls.length > 0 ? true : null));
    if (loss === "killed") await first.daemon.kill();
    else await first.proxy.goOffline();

    const work = await executionOf(job);
    const branch = branchIn(work);
    const pushed = await remote.tip(branch);
    expect(pushed === null).toBe(!isPushed);
    // Its own agent would be claude, and it has no script for any.
    const second = await startDirect({
      workspaceDriver: other,
      tags: { ...TAGS, agents: ["claude", "pi"] },
      gitConfig: ofSecond.gitConfig,
      script: [],
    });
    const { last, executions } = await settled(job);

    expect(executions.map(({ id, worker_id }) => [id, worker_id])).toEqual([
      [work.id, first.id],
      [last.id, second.id],
    ]);
    const { bundle } = await checkpointOf(first, work.id);
    const tip = await remote.tip(branch);
    if (bundle.kind !== "present" || !tip || !last.pr) throw new Error("expected a bundle, a commit and a pull request");
    if (pushed !== null) expect(tip).toBe(pushed);
    // The bundle has the very commit that the branch has.
    expect(await remote.verifyBundle({ bundle: bundle.bytes, base, branch, tip })).toEqual([tip]);
    expect(only((await remote.commits(branch)).filter(({ id }) => id !== base))).toMatchObject({
      id: tip,
      parents: [base],
      executions: [work.id],
      message: `${MESSAGE}\n\nNirvana-Execution: ${work.id}\n`,
    });
    expect([ofFirst.pushes(), ofSecond.pushes()]).toEqual(isPushed ? [1, 0] : [0, 1]);
    expect(await forge.pullRequest(last.pr)).toMatchObject({ open: true, draft: false, branch, base: MAIN, body: MESSAGE, commit: tip });

    // The replacement settles the job, and the work stays that of the first worker.
    expect(last).toMatchObject({ branch, commit: tip, publishing_at: null });
    expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE, agent: "pi", agent_session_id: "session-1", commit: tip });
    const [original] = executions;
    expect(original).toMatchObject({ agent: "pi", agent_session_id: "session-1", workspace: { driver: one, branch }, result: null });
    expect(original?.publishing_at).not.toBeNull();
    expect([second.runsOf("job", last.id), second.runsOf("publishing", work.id)]).toEqual([[], []]);

    const forgeCalls = forge.calls.length;
    const firstPushes = ofFirst.pushes();
    if (loss === "killed") await first.daemon.restart();
    else first.proxy.goOnline();
    const renewal = await until(
      "the answer to the renewal",
      () => first.proxy.callsOf("lease_renew").find(({ connection, stale }) => connection === 2 && stale !== undefined) ?? null,
    );
    expect(renewal.stale).toEqual([work.lease_id]);
    await expectCleaned(run, first, work.id);
    await until("a claim without it", () =>
      first.proxy.callsOf("lease_acquire").some(({ connection, params }) => connection === 2 && params.execution_ids.length === 0)
        ? true
        : null,
    );
    expect(ofFirst.pushes()).toBe(firstPushes);
    expect(forge.calls).toHaveLength(forgeCalls);
    expect(await remote.tip(branch)).toBe(tip);
    // The answer said that the lease is gone, so what had not got through before is not sent again.
    expect(
      first.proxy.callsOf("job_publishing").filter(({ connection, params }) => connection === 2 && params.execution_id === work.id),
    ).toEqual([]);

    const fresh = await settled(await create(undefined, { required_tags: { gpu: [GPU] } }));
    expect(fresh.last).toMatchObject({ worker_id: first.id, result: { reason: "completed" } });
    // The hook does see the pushes of this worker.
    expect(ofFirst.pushes()).toBe(firstPushes + 1);
    expect(first.proxy.callsOf("job_finished").map(({ params }) => params.execution_id)).toEqual([fresh.last.id]);
    await expectGone(run, [...executions, ...fresh.executions]);
  },
);
