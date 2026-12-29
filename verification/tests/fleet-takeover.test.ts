import { expect, test } from "bun:test";
import { only, TAGS } from "../src/plane.ts";
import { MAIN, MESSAGE, WORK, jobRuns, publisherRuns, session, commits, writes, done } from "../src/script.ts";
import { branchIn, checkpointOf, FOREVER, useWorlds } from "../src/world.ts";

const startWorld = useWorlds();
const LOSSES = ["cut off", "killed"] as const;
const STAGES = ["before its push", "after its push"] as const;
/** Only the first worker has it, so that a job can be meant for that one. */
const GPU = "first";

test.each(STAGES.flatMap((stage) => LOSSES.map((loss) => [loss, stage] as const)))(
  "the work of a worker that is %s %s is published by another one, as it is",
  async (loss, stage) => {
    const world = await startWorld({ leaseTtlSeconds: 1 });
    const { remote, base, forge, until, startWorker, create, statusIs, executionOf, settled, expectGone } = world;
    const isPushed = stage === "after its push";
    const first = await startWorker({
      tags: { ...TAGS, agents: ["pi"], gpu: GPU },
      // Neither a retry of the call nor one of the pull request may come before the worker is lost.
      httpTimeoutMs: 10_000,
      retryDelayMs: 2000,
    });
    if (isPushed) forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
    else first.network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
    const job = await create(undefined, { required_tags: { agents: ["pi"] } });
    await statusIs(job, "publishing");
    if (isPushed) await until("the pull request", () => (forge.calls.length > 0 ? true : null));
    if (loss === "killed") first.daemon.kill();
    else first.network.goOffline();

    const work = await executionOf(job);
    const branch = branchIn(work);
    const pushed = remote.tip(branch);
    expect(pushed === null).toBe(!isPushed);
    // Its own agent would be claude, and it has no script for any.
    const second = await startWorker({ tags: { ...TAGS, agents: ["claude", "pi"] }, script: [] });
    const { last, executions } = await settled(job);

    expect(executions.map(({ id, worker_id }) => [id, worker_id])).toEqual([
      [work.id, first.id],
      [last.id, second.id],
    ]);
    const { bundle } = await checkpointOf(first, work.id);
    const tip = remote.tip(branch);
    if (bundle.kind !== "present" || !tip || !last.pr) throw new Error("expected a bundle, a commit and a pull request");
    if (pushed !== null) expect(tip).toBe(pushed);
    // What the first worker made of its work got into the checkpoint, and from there to the second one, byte by byte.
    const made = first.machine.exported.get(work.id) ?? new Uint8Array();
    expect(Buffer.from(bundle.bytes).equals(made)).toBe(true);
    const taken = second.machine.imported.get(branch);
    expect(taken && Buffer.from(taken).equals(made)).toBe(isPushed ? undefined : true);
    // The bundle has the very commit that the branch has.
    expect(remote.verifyBundle({ bundle: bundle.bytes, base, branch, tip })).toEqual([tip]);
    const message = `${MESSAGE}\n\nNirvana-Execution: ${work.id}\n`;
    expect(only(remote.history(branch).filter(({ id }) => id !== base))).toMatchObject({
      id: tip,
      parents: [base],
      executions: [work.id],
      message,
    });
    const pushes = () => [first, second].map(({ machine }) => machine.countOf("repository.push"));
    expect(pushes()).toEqual(isPushed ? [1, 0] : [0, 1]);
    const intended = { open: true, draft: false, branch, base: MAIN, body: MESSAGE, commit: tip };
    expect(forge.pullRequest(last.pr)).toMatchObject(intended);

    // The replacement settles the job, and the work stays that of the first worker.
    expect(last).toMatchObject({ branch, commit: tip, publishing_at: null });
    expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE, agent: "pi", agent_session_id: "session-1", commit: tip });
    const [original] = executions;
    expect(original).toMatchObject({ agent: "pi", agent_session_id: "session-1", workspace: { branch }, result: null });
    expect(original?.publishing_at).not.toBeNull();
    expect([second.machine.jobRunsOf(last.id), second.machine.publishingRunsOf(work.id)]).toEqual([[], []]);

    const forgeCalls = forge.calls.length;
    const [firstPushes = 0] = pushes();
    if (loss === "killed") await first.daemon.restart();
    else first.network.goOnline();
    const renewal = await until(
      "the answer to the renewal",
      () => first.network.callsOf("lease_renew").find(({ connection, stale }) => connection === 2 && stale !== undefined) ?? null,
    );
    expect(renewal.stale).toEqual([work.lease_id]);
    await expectGone(work.id);
    await until("a claim without it", () =>
      first.network.callsOf("lease_acquire").some(({ connection, params }) => connection === 2 && params.execution_ids.length === 0)
        ? true
        : null,
    );
    expect(pushes()[0]).toBe(firstPushes);
    expect(forge.calls).toHaveLength(forgeCalls);
    expect(remote.tip(branch)).toBe(tip);
    // The answer said that the lease is gone, so what had not got through before is not sent again.
    const repeated = first.network
      .callsOf("job_publishing")
      .filter(({ connection, params }) => connection === 2 && params.execution_id === work.id);
    expect(repeated).toEqual([]);

    const fresh = await settled(await create(undefined, { required_tags: { gpu: [GPU] } }));
    expect(fresh.last).toMatchObject({ worker_id: first.id, result: { reason: "completed" } });
    expect(pushes()[0]).toBe(firstPushes + 1);
    expect(first.network.callsOf("job_finished").map(({ params }) => params.execution_id)).toEqual([fresh.last.id]);
    await expectGone(...[...executions, ...fresh.executions].map(({ id }) => id));
  },
);

test("two successive takeovers publish both commits of the original checkpoint exactly once", async () => {
  const { startWorker, create, executionOf, expireLease, statusIs, settled, until, remote, base, forge, expectGone } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const first = await startWorker({
    script: [
      jobRuns(WORK),
      publisherRuns({ steps: [session("publisher"), commits("First"), writes("second.txt", "second"), commits("Second")], end: done() }),
    ],
  });
  first.network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
  const job = await create();
  await statusIs(job, "publishing");
  const work = await executionOf(job);
  const branch = branchIn(work);
  const { bundle } = await checkpointOf(first, work.id);
  if (bundle.kind !== "present") throw new Error("no work");
  first.daemon.kill();
  await expireLease(job);
  const second = await startWorker({ script: [], faults: ({ machine }) => machine.failNext("repository.push", { until: FOREVER }) });
  await until("second worker ready to push", () => (second.machine.countOf("repository.push") === 1 ? true : null));
  expect(remote.tip(branch)).toBeNull();
  second.daemon.kill();
  await expireLease(job);
  const third = await startWorker({ script: [] });
  const { executions, last } = await settled(job);
  expect(executions.map((e) => e.worker_id)).toEqual([first.id, second.id, third.id]);
  expect(executions.map((e) => e.result?.reason ?? null)).toEqual([null, null, "completed"]);
  expect(executions.filter((e) => e.publishing_at !== null).map((e) => e.id)).toEqual([work.id]);
  for (const worker of [second, third]) {
    const grant = only(worker.network.callsOf("lease_acquire").flatMap((call) => call.leases ?? []));
    expect(grant.publishing?.work_execution_id).toBe(work.id);
    expect(worker.machine.imported.get(branch)).toEqual(bundle.bytes);
    expect(worker.machine.transfers.map((t) => [t.operation, t.execution, t.status])).toEqual([["GET", work.id, 200]]);
  }
  if (!last.commit || !last.pr) throw new Error("missing settlement");
  const [tip, prior, root] = remote.history(branch);
  if (!prior) throw new Error("missing first commit");
  expect(root?.id).toBe(base);
  expect(prior).toMatchObject({ parents: [base], executions: [work.id] });
  expect(tip).toMatchObject({ id: last.commit, parents: [prior.id], executions: [work.id] });
  expect(remote.verifyBundle({ bundle: bundle.bytes, branch, base, tip: last.commit })).toEqual([prior.id, last.commit]);
  expect(remote.readFile(branch, "work.txt")).toBe("work\n");
  expect(remote.readFile(branch, "second.txt")).toBe("second");
  expect(forge.pullRequest(last.pr)).toMatchObject({ commit: last.commit, body: "Second", draft: false });
  await first.daemon.restart();
  await second.daemon.restart();
  await expectGone(...executions.map((e) => e.id));
  expect([first, second, third].map((w) => w.network.callsOf("job_finished").length)).toEqual([0, 0, 1]);
  expect(forge.calls.map((c) => c.method)).toEqual(["forge_find_pr", "forge_create_pr"]);
});
