import { expect, test } from "bun:test";
import { TAGS } from "../src/plane.ts";
import { done, hang, jobRuns, MESSAGE, PUBLISH, publisherRuns, session, writes } from "../src/script.ts";
import { branchIn, gate, methodsOf, useWorlds } from "../src/world.ts";

const startWorld = useWorlds();
/** Only the first worker has it, so that a job can be meant for that one. */
const GPU = "first";

test.each(["is cut off", "is killed"] as const)(
  "a worker that %s while its agent works loses the job to another one, and then takes up fresh work",
  async (loss) => {
    const world = await startWorld({ leaseTtlSeconds: 1 });
    const { remote, forge, until, startWorker, create, statusIs, executionOf, settled, expectGone } = world;
    // The agent of the lost job hangs for good. That of the fresh one is found to hang, and is resumed.
    const stuck = { steps: [session("first"), writes("lost.txt", "lost\n")], end: hang };
    const first = await startWorker({
      tags: { ...TAGS, gpu: GPU },
      script: [jobRuns(stuck, { steps: [writes("fresh.txt", "fresh\n")], end: done() }), publisherRuns(PUBLISH)],
    });
    const job = await create();
    await statusIs(job, "running");
    const lost = await executionOf(job);
    expect(first.machine.alive()).toEqual([lost.id]);
    const second = await startWorker();

    if (loss === "is killed") first.daemon.kill();
    else first.network.goOffline();
    const { last, executions } = await settled(job);
    expect(executions.map(({ worker_id }) => worker_id)).toEqual([first.id, second.id]);
    expect(executions[0]).toMatchObject({ id: lost.id, result: null, publishing_at: null, commit: null, pr: null });
    expect(last).toMatchObject({ agent_session_id: "session-1", result: { reason: "completed", summary: MESSAGE } });
    // It starts from the base again, and not from what the lost agent has left.
    expect(second.machine.jobRunsOf(last.id)).toStrictEqual([{ role: "job", execution: last.id, agent: "claude", prompt: "Do it" }]);
    expect(remote.readFile(branchIn(last), "work.txt")).toBe("work\n");
    expect(remote.readFile(branchIn(last), "lost.txt")).toBeNull();
    // Nobody has told a worker that was cut off yet, and one that was killed could not stop its agent.
    expect(first.machine.alive()).toEqual([lost.id]);

    if (loss === "is killed") await first.daemon.restart();
    else first.network.goOnline();
    const renewal = await until(
      "the answer to the renewal",
      () => first.network.callsOf("lease_renew").find(({ connection, stale }) => connection === 2 && stale !== undefined) ?? null,
    );
    expect(renewal.params.lease_ids).toEqual([lost.lease_id]);
    expect(renewal.stale).toEqual([lost.lease_id]);
    expect(methodsOf(first, 2).slice(0, 2)).toEqual(["worker_subscribe", "lease_renew"]);
    await expectGone(lost.id);

    const fresh = await settled(await create(undefined, { idle_timeout: 1, required_tags: { gpu: [GPU] } }));
    expect(fresh.executions).toHaveLength(1);
    expect(fresh.last).toMatchObject({ worker_id: first.id, result: { reason: "completed", summary: MESSAGE } });
    expect(remote.readFile(branchIn(fresh.last), "fresh.txt")).toBe("fresh\n");
    const reports = first.network.calls.filter(({ method }) => method.startsWith("job_"));
    const ofLost = reports.filter(({ params }) => "execution_id" in params && params.execution_id === lost.id);
    expect(ofLost.map(({ method, connection }) => [method, connection])).toEqual([["job_started", 1]]);
    expect(first.machine.jobRunsOf(lost.id)).toHaveLength(1);
    expect(first.machine.transfers.map(({ execution }) => execution)).toEqual([fresh.last.id]);

    // One branch and one pull request for each job, and none for the lost execution.
    expect(remote.branches()).toHaveLength(3);
    expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_create_pr"]);
    await expectGone(...executions.map(({ id }) => id), fresh.last.id);
  },
);

test("a partitioned worker finishes locally but only its replacement publishes", async () => {
  const { startWorker, create, statusIs, executionOf, settled, until, expectGone, remote, forge, get } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const finish = gate();
  const first = await startWorker({
    script: [
      jobRuns({ steps: [session(), writes("lost.txt", "lost"), { kind: "wait", until: finish.promise }], end: done() }),
      publisherRuns(PUBLISH),
    ],
  });
  const job = await create();
  await statusIs(job, "running");
  const lost = await executionOf(job);
  first.network.goOffline();
  const second = await startWorker();
  finish.resolve(null);
  await until("local completion", () => (first.machine.countOf("environment.stop") === 1 ? true : null));
  expect(first.machine.alive()).toEqual([]);
  expect(first.machine.holds(lost.id)).toBe(true);
  const { last } = await settled(job);
  expect(last).toMatchObject({ worker_id: second.id, result: { reason: "completed" } });
  first.network.goOnline();
  await expectGone(lost.id, last.id);
  expect(first.network.callsOf("lease_renew").at(-1)?.stale).toEqual([lost.lease_id]);
  expect(first.machine.events.filter((e) => e.kind === "destroyed").map((e) => e.execution)).toEqual([lost.id]);
  expect(first.machine.transfers).toEqual([]);
  expect(first.machine.countOf("repository.push")).toBe(0);
  expect(first.network.callsOf("job_publishing")).toEqual([]);
  expect(first.network.callsOf("job_finished")).toEqual([]);
  expect(remote.readFile(branchIn(last), "lost.txt")).toBeNull();
  expect(forge.calls.map((c) => c.method)).toEqual(["forge_create_pr"]);
  expect((await get(job)).executions.map((e) => e.result?.reason ?? null)).toEqual([null, "completed"]);
});
