import { expect, test } from "bun:test";
import { packCheckpoint } from "../src/checkpoint.ts";
import { bundleOf, Remote } from "../src/commits.ts";
import { branchName, gitRef } from "@nirvana/wire";
import type { JobId } from "@nirvana/wire";
import { TAGS, USAGE } from "../src/plane.ts";
import {
  ASKED,
  MAIN,
  MESSAGE,
  PUBLISH,
  WORK,
  asks,
  commits,
  done,
  jobRuns,
  publisherRuns,
  session,
  type AgentStep,
  crash,
} from "../src/script.ts";
import { FOREVER, branchIn, checkpointOf, methodsOf, useWorlds, type Worker, type WorkerOptions, textOf, gate } from "../src/world.ts";

const startWorld = useWorlds();
/** A replacement runs no agent, unless it has to merge. */
const NO_AGENT: WorkerOptions = { script: [] };

/** A worker that is lost as soon as the control plane has its checkpoint, before it pushes. */
async function lostBeforePush(options: WorkerOptions = {}) {
  const world = await startWorld({ leaseTtlSeconds: 1 });
  const first = await world.startWorker(options);
  first.network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
  const lose = async (job: JobId) => {
    await world.statusIs(job, "publishing");
    first.daemon.kill();
    return world.executionOf(job);
  };
  return { ...world, first, lose };
}

test("work that was not pushed is taken from the bundle, as it is", async () => {
  const { remote, base, forge, startWorker, create, settled, first, lose } = await lostBeforePush({});
  const job = await create();
  const work = await lose(job);
  const branch = branchIn(work);
  expect(remote.tip(branch)).toBeNull();
  const second = await startWorker({ ...NO_AGENT });
  const { last } = await settled(job);

  expect(last.id).not.toBe(work.id);
  const tip = remote.tip(branch);
  if (!tip || !last.pr) throw new Error("expected a commit and a pull request");
  const { bundle } = await checkpointOf(first, work.id);
  if (bundle.kind !== "present") throw new Error("expected a bundle");
  expect(remote.verifyBundle({ bundle: bundle.bytes, base, branch, tip })).toEqual([tip]);
  expect(remote.newestCommitOf(branch, work.id)?.id).toBe(tip);
  expect(last).toMatchObject({ branch, commit: tip });
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE, agent: "claude", agent_session_id: "session-1" });
  expect(forge.pullRequest(last.pr)).toMatchObject({ body: MESSAGE, draft: false, base: MAIN });
  // It neither starts nor stores anything of its own.
  expect(methodsOf(second).filter((method) => method.startsWith("job_"))).toEqual(["job_finished"]);
  expect(second.machine.transfers.map(({ operation, execution }) => [operation, execution])).toEqual([["GET", work.id]]);
});

test("work that was pushed is found by its trailer, below what others pushed later", async () => {
  const { remote, forge, startWorker, create, statusIs, settled, executionOf, until } = await startWorld({ leaseTtlSeconds: 1 });
  const first = await startWorker({ retryDelayMs: 2000 });
  forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const job = await create();
  await until("the pull request", () => (forge.calls.length > 0 ? true : null));
  first.daemon.kill();
  const work = await executionOf(job);
  const branch = branchIn(work);
  const pushed = remote.tip(branch);
  const later = remote.pushCommit(branch, { message: "Emergency", files: { "e.txt": "e" } });
  await statusIs(job, "publishing");
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: pushed, result: { reason: "completed", summary: MESSAGE } });
  expect(remote.tip(branch)).toBe(later);
  if (!last.pr) throw new Error("expected a pull request");
  expect(forge.pullRequest(last.pr)).toMatchObject({ commit: later, body: MESSAGE });
});

test("work that was pushed is not pushed again", async () => {
  const { remote, forge, startWorker, create, statusIs, settled, executionOf, until } = await startWorld({ leaseTtlSeconds: 1 });
  const first = await startWorker({ retryDelayMs: 2000 });
  forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const job = await create();
  await until("the pull request", () => (forge.calls.length > 0 ? true : null));
  first.daemon.kill();
  const pushed = remote.tip(branchIn(await executionOf(job)));
  remote.isRefusing = true;
  await statusIs(job, "publishing");
  const second = await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: pushed, result: { reason: "completed", summary: MESSAGE } });
  expect(second.machine.countOf("repository.push")).toBe(0);
});

test("work that was merged before it was pushed is found by its newest commit", async () => {
  const { remote, forge, startWorker, create, statusIs, settled, executionOf, until, callOf } = await startWorld({ leaseTtlSeconds: 1 });
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const merged = `${MESSAGE}\n\nMerged`;
  const theirs = gitRef("refs/remotes/origin/feature");
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: merged, resolutions: { "work.txt": "both\n" } } };
  const script = [jobRuns(WORK), publisherRuns(PUBLISH, { steps: [session("m"), merge], end: done() })];
  const first = await startWorker({ retryDelayMs: 2000, script });
  const release = Promise.withResolvers<null>();
  first.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  forge.failNext({ method: "forge_update_pr", reason: "transient_error" });
  const job = await create({ target_pr });
  await callOf(first, "job_publishing");
  remote.pushCommit(branch, { message: "Theirs", files: { "work.txt": "theirs\n" } });
  release.resolve(null);
  await until("the update", () => (forge.calls.some(({ method }) => method === "forge_update_pr") ? true : null));
  first.daemon.kill();

  const { id: work } = await executionOf(job);
  const [tip, ...others] = remote.history(branch);
  expect(tip?.executions).toEqual([work]);
  expect(others.filter(({ executions }) => executions.includes(work))).toHaveLength(1);
  remote.isRefusing = true;
  await statusIs(job, "publishing");
  const second = await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: tip?.id, pr: target_pr, result: { reason: "completed", summary: merged } });
  expect(second.machine.countOf("repository.push")).toBe(0);
});

test("a pull request that the lost worker has opened is reused", async () => {
  const { forge, startWorker, create, settled, callOf } = await startWorld({ leaseTtlSeconds: 1 });
  const first = await startWorker();
  first.network.failNext("job_finished", { kind: "hold_call", until: FOREVER });
  const job = await create();
  await callOf(first, "job_finished");
  first.daemon.kill();
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_find_pr"]);
});

test("a competing push is merged by the replacement", async () => {
  const { remote, startWorker, create, settled, first, lose } = await lostBeforePush({});
  const job = await create();
  const work = await lose(job);
  const branch = branchIn(work);
  const competing = remote.pushCommit(branch, { message: "Theirs", files: { "work.txt": "theirs\n" } });
  const merged = `${MESSAGE}\n\nMerged`;
  const merge = {
    kind: "merge",
    theirs: gitRef(`refs/remotes/origin/${branch}`),
    commit: { message: merged, resolutions: { "work.txt": "both\n" } },
  } as const satisfies AgentStep;
  const second = await startWorker({ script: [publisherRuns({ steps: [session("m"), merge], end: done() })] });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed", summary: merged });
  const [tip] = remote.history(branch);
  expect(tip).toMatchObject({ id: last.commit, executions: [work.id] });
  expect(tip?.parents).toContain(competing);
  expect(remote.readFile(branch, "work.txt")).toBe("both\n");
  expect(second.machine.publishingRunsOf(work.id)).toStrictEqual([
    {
      role: "publishing",
      execution: last.id,
      workExecution: work.id,
      agent: "claude",
      branch,
      prompt: expect.stringContaining(merge.theirs),
    },
  ]);
  expect(first.machine.transfers).toHaveLength(1);
  expect(second.machine.transfers.every(({ operation }) => operation === "GET")).toBe(true);
});

test("a merge by the replacement that restores a file which the lost work deleted is made again", async () => {
  const work = { ...WORK, steps: [...WORK.steps, { kind: "delete_file", path: "old.txt" } as const] };
  const { remote, startWorker, create, settled, lose } = await lostBeforePush({ script: [jobRuns(work), publisherRuns(PUBLISH)] });
  const job = await create();
  const branch = branchIn(await lose(job));
  remote.pushCommit(branch, { message: "Theirs", files: { "t.txt": "t" } });
  const theirs = gitRef(`refs/remotes/origin/${branch}`);
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: "Merged", resolutions: {} } };
  const restore: AgentStep = { kind: "write_file", path: "old.txt", content: "old\n" };
  const wrong = { steps: [session("m"), merge, restore, commits("Restored")], end: done() };
  await startWorker({ script: [publisherRuns(wrong, { steps: [session("n"), merge], end: done() })] });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect(remote.readFile(branch, "old.txt")).toBeNull();
});

test("a workspace whose creation was interrupted is made again", async () => {
  const { remote, startWorker, create, settled, lose, until } = await lostBeforePush();
  const job = await create();
  const branch = branchIn(await lose(job));
  remote.pushCommit(branch, { message: "Theirs", files: { "work.txt": "theirs\n" } });
  const merged = `${MESSAGE}\n\nMerged`;
  const theirs = gitRef(`refs/remotes/origin/${branch}`);
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: merged, resolutions: { "work.txt": "both\n" } } };
  const second = await startWorker({
    script: [publisherRuns({ steps: [session("m"), merge], end: done() })],
    faults: ({ machine }) => machine.failNext("environment.prepare", { until: FOREVER }),
  });
  await until("the workspace", () => (second.machine.countOf("environment.prepare") === 1 ? true : null));
  second.daemon.kill();
  await second.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed", summary: merged });
  expect(remote.readFile(branch, "work.txt")).toBe("both\n");
  expect(second.machine.countOf("environment.prepare")).toBe(2);
});

test("work without changes needs no branch and no pull request", async () => {
  const { forge, startWorker, create, settled, lose } = await lostBeforePush({
    script: [jobRuns({ steps: [session()], end: done("Nothing") })],
  });
  const job = await create();
  await lose(job);
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: null, pr: null, result: { reason: "completed", summary: "Nothing" } });
  expect(forge.calls).toEqual([]);
});

test("a question of a lost worker is asked by its replacement, with the draft", async () => {
  const { forge, startWorker, create, settled, lose } = await lostBeforePush({
    script: [jobRuns({ ...WORK, end: asks }), publisherRuns(PUBLISH)],
  });
  const job = await create();
  const work = await lose(job);
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "input_required", question: { id: "question-1", text: ASKED, execution_id: work.id } });
  if (!last.pr) throw new Error("expected a pull request");
  expect(forge.pullRequest(last.pr)).toMatchObject({ draft: true, body: MESSAGE });
});

test("a target pull request is updated by the replacement", async () => {
  const { remote, forge, startWorker, create, settled, lose } = await lostBeforePush();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: branchName("release"), commit, draft: true });
  const job = await create({ target_pr });
  await lose(job);
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ pr: target_pr, branch });
  expect(forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: MESSAGE, commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_read_pr", "forge_update_pr"]);
});

test("a target pull request is updated by the replacement also when there is nothing to push", async () => {
  const { remote, forge, startWorker, create, settled, lose } = await lostBeforePush({
    script: [jobRuns({ steps: [session()], end: done("Nothing") })],
  });
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit, draft: true });
  const job = await create({ target_pr });
  await lose(job);
  const second = await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: null, pr: target_pr, result: { reason: "completed", summary: "Nothing" } });
  expect(forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: "Nothing", commit });
  expect(remote.tip(branch)).toBe(commit);
  expect(second.machine.countOf("repository.push")).toBe(0);
});

test("a download is retried with a fresh URL, and a restarted replacement goes on", async () => {
  const { startWorker, create, settled, lose, forge, callOf } = await lostBeforePush();
  const job = await create();
  await lose(job);
  const faults = (worker: Worker) => {
    worker.machine.failTransfers("GET", 403, 503, "abort");
    worker.network.failNext("job_finished", { kind: "hold_call", until: FOREVER });
  };
  const second = await startWorker({ ...NO_AGENT, faults });
  await callOf(second, "job_finished");
  second.daemon.kill();
  await second.daemon.restart();
  const { last, executions } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(executions).toHaveLength(2);
  expect(second.machine.transfers.slice(0, 4).map(({ status }) => status)).toEqual([403, 503, "abort", 200]);
  expect(forge.calls.filter(({ method }) => method === "forge_create_pr")).toHaveLength(1);
});

test.each([
  ["fails for good", 12, 503],
  ["is refused", 1, 400],
] as const)("a download that %s fails the job", async (_name, times, status) => {
  const { remote, startWorker, create, settled, lose } = await lostBeforePush();
  const job = await create();
  await lose(job);
  const faults = (worker: Worker) => worker.machine.failTransfers("GET", ...Array.from({ length: times }, () => status));
  const second = await startWorker({ ...NO_AGENT, retryDelayMs: 5, faults });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", agent: "claude", summary: expect.stringContaining(`HTTP ${status}`) });
  expect(second.machine.transfers).toHaveLength(times);
  expect(second.network.calls.every(({ connection }) => connection === 1)).toBe(true);
  expect(remote.branches()).toEqual([MAIN]);
});

test("the retries of a takeover are counted over a restart, although its download succeeds again", async () => {
  const { remote, startWorker, create, settled, lose, until } = await lostBeforePush();
  const job = await create();
  await lose(job);
  remote.isGone = true;
  const second = await startWorker({ ...NO_AGENT, retryDelayMs: 300 });
  await until("the second failed fetch", () => (second.machine.countOf("repository.fetch") === 2 ? true : null));
  expect(second.machine.countOf("repository.fetch")).toBe(2);
  second.daemon.kill();
  await second.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("fetch") });
  expect(second.machine.countOf("repository.fetch")).toBe(4);
  expect(second.machine.transfers.map(({ operation, status }) => [operation, status])).toEqual([
    ["GET", 200],
    ["GET", 200],
  ]);
});

test("a final message that was pushed and cannot be reported fails the job, and opens no pull request", async () => {
  const { remote, forge, startWorker, create, settled, lose } = await lostBeforePush();
  const job = await create();
  const work = await lose(job);
  const message = `${"x".repeat(9 * 1024 ** 2)}\n\nNirvana-Execution: ${work.id}\n`;
  remote.pushCommit(branchIn(work), { message, files: { "work.txt": "work\n" } });
  const second = await startWorker({ ...NO_AGENT, httpTimeoutMs: 10_000 });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(second.network.callsOf("job_finished").map(({ refusal }) => refusal)).toEqual([null]);
  expect(forge.calls).toEqual([]);
});

test("a bundle whose content was changed is not published", async () => {
  const { remote, storage, startWorker, create, settled, first, lose } = await lostBeforePush();
  const job = await create();
  const work = await lose(job);
  const { transcript, base, result, bundle } = await checkpointOf(first, work.id);
  if (result === null || bundle.kind !== "present") throw new Error("expected finished work");
  const text = Buffer.from(bundle.bytes).toString();
  const changed = text.replace('"work\\n"', '"evil\\n"');
  expect(changed).not.toBe(text);
  const bytes = new TextEncoder().encode(changed);
  storage.objects.set(work.id, await packCheckpoint({ transcript, base, result, bundle: { kind: "present", bytes } }));
  const second = await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("damaged") });
  expect(second.machine.countOf("repository.push")).toBe(0);
  expect(remote.branches()).toEqual([MAIN]);
});

test.each([
  ["two workers", [["left"], ["right"]]],
  ["one worker", [["left", "right"]]],
])("no time passes for checkpoints that %s decode at the same time", async (_name, successors) => {
  const { startWorker, create, statusIs, settled, expireLease } = await startWorld({ leaseTtlSeconds: 1 });
  const lost = [];
  for (const kind of ["left", "right"]) {
    const steps: AgentStep[] = [session(), { kind: "write_session_file", path: "extra", content: kind }];
    const author = await startWorker({ tags: { ...TAGS, gpu: kind }, script: [jobRuns({ steps, end: done("Nothing") })] });
    author.network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
    const job = await create(undefined, { required_tags: { gpu: [kind, `${kind}-again`, "both"] } });
    await statusIs(job, "publishing");
    author.daemon.kill();
    lost.push(job);
  }
  // Every claim waits until both leases have run out, so that all the work is granted at once.
  const claims = gate();
  const workers: Worker[] = [];
  for (const kinds of successors) {
    const gpu = kinds.length > 1 ? "both" : `${kinds.join()}-again`;
    const faults = ({ network }: Worker) => network.failNext("lease_acquire", { kind: "hold_call", until: claims.promise });
    workers.push(await startWorker({ ...NO_AGENT, tags: { ...TAGS, gpu }, httpTimeoutMs: 60_000, faults }));
  }
  for (const job of lost) await expireLease(job);
  claims.resolve(null);

  const decoded = [];
  for (const job of lost) {
    const { last, executions } = await settled(job);
    expect(last.result?.reason).toBe("completed");
    const branch = executions[0]?.workspace?.branch;
    const asked = workers.flatMap(({ machine }) => machine.effects).filter(({ owner }) => owner === last.id || owner === branch);
    const index = asked.findIndex(({ name }) => name === "transfer.download");
    decoded.push([asked[index]?.at, asked[index + 1]?.at]);
  }
  const [[start] = []] = decoded;
  expect(start).toBeNumber();
  // Both began at the same time, and each went on at that time too.
  expect(decoded).toEqual([
    [start, start],
    [start, start],
  ]);
});

test("a bundle whose base is nowhere fails the job", async () => {
  const { remote, startWorker, joinByHand, create, settled, upload, startOf } = await startWorld({ leaseTtlSeconds: 1 });
  const elsewhere = new Remote();
  const base = elsewhere.seed({ "x.txt": "x" });
  const job = await create();
  const author = await joinByHand();
  const grant = await author.claimOne();
  const start = startOf(grant);
  const { branch } = start.workspace;
  const message = `Work\n\nNirvana-Execution: ${grant.execution_id}\n`;
  const tip = elsewhere.pushCommit(branch, { message, files: { "y.txt": "y" } });
  const bytes = bundleOf(elsewhere.commits, branch, base, tip);
  await author.socket.call("job_started", { ...start, workspace: { ...start.workspace, baseSha: base } });
  const end = { kind: "completed", summary: "Work", usage: USAGE } as const;
  const result = { agent: "claude", agent_session_id: start.agent_session_id, end };
  const archive = await packCheckpoint({ transcript: new Map(), base, result, bundle: { kind: "present", bytes } });
  expect(await upload(grant.checkpoint_upload, archive)).toBe(200);
  await author.publish(grant);
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining(base) });
  expect(remote.branches()).toEqual([MAIN]);
});

const CONTINUED = [
  jobRuns({ steps: [{ kind: "write_file", path: "more.txt", content: "more\n" }], end: done("Both done") }),
  publisherRuns(PUBLISH),
];

test("a reply continues the session on another worker, on the same pull request", async () => {
  const { admin, remote, forge, startWorker, create, settled } = await startWorld();
  const first = await startWorker({ script: [jobRuns({ ...WORK, end: asks }), publisherRuns(PUBLISH)] });
  const asked = await settled(await create());
  await first.daemon.stop();
  const { pr, commit, branch } = asked.last;
  if (!pr || !commit || !branch) throw new Error("expected a draft");
  const { reply_id, job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });

  const faults = (worker: Worker) => worker.machine.failTransfers("GET", 403);
  const second = await startWorker({ script: CONTINUED, faults });
  const { last } = await settled(job_id);
  expect(last).toMatchObject({ pr, branch, workspace: { baseSha: commit, branch }, agent_session_id: "session-1" });
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE });
  expect(second.machine.jobRunsOf(last.id)).toStrictEqual([
    {
      role: "job",
      execution: last.id,
      agent: "claude",
      prompt: "Do it",
      session: "session-1",
      reply: { question_id: "question-1", reply_id, text: "The first" },
    },
  ]);
  expect(remote.history(branch)[0]).toMatchObject({ parents: [commit], executions: [last.id] });
  expect(remote.readFile(branch, "work.txt")).toBe("work\n");
  expect(forge.pullRequest(pr)).toMatchObject({ draft: false, body: MESSAGE, commit: last.commit });
  // The transcript goes on where that of the question ended.
  expect([...(await checkpointOf(second, last.id)).transcript.values()].map((bytes) => textOf(bytes))).toEqual([
    expect.stringMatching(/session_started.*question.*Both done/su),
  ]);
});

test("a continuation without a pull request starts at the base, and opens one", async () => {
  const { admin, remote, base, startWorker, create, settled } = await startWorld();
  const first = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  const asked = await settled(await create());
  await first.daemon.stop();
  expect(asked.last.pr).toBeNull();
  const { job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  await startWorker({ script: CONTINUED });
  const { last } = await settled(job_id);
  expect(last.pr).not.toBeNull();
  expect(remote.history(branchIn(last))[0]?.parents).toEqual([base]);
});

test("a continuation whose transcript cannot be downloaded fails, and can be resumed again", async () => {
  const { admin, startWorker, create, settled } = await startWorld();
  const script = [jobRuns({ steps: [session()], end: asks })];
  const first = await startWorker({ script });
  const asked = await settled(await create());
  await first.daemon.stop();
  const { job_id, reply_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  const second = await startWorker({ script: CONTINUED, faults: ({ machine }) => machine.failTransfers("GET", 503, 503, 503) });
  const { last } = await settled(job_id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("download") });
  expect(second.machine.jobRunsOf(last.id)).toEqual([]);
  const again = await settled((await admin.call("reply_resume", { reply_id })).job_id);
  expect(again.last.result?.reason).toBe("completed");
});

test("a download that was cut short by a lost connection goes on after the next renewal", async () => {
  const { admin, startWorker, create, settled, callOf, until } = await startWorld({ leaseTtlSeconds: 5 });
  const first = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  const asked = await settled(await create());
  await first.daemon.stop();
  const second = await startWorker({ script: CONTINUED, retryDelayMs: 300 });
  const interrupted = gate();
  second.machine.failNext("transfer.download", { until: interrupted.promise });
  second.machine.failTransfers("GET", 503, 503);
  const { job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  await until("in-flight download", () => (second.machine.countOf("transfer.download") === 1 ? true : null));
  expect(second.machine.transfers).toEqual([]);
  second.network.goOffline();
  const renewal = gate();
  second.network.failNext("lease_renew", { kind: "hold_response", until: renewal.promise });
  const renewals = second.network.callsOf("lease_renew").length;
  second.network.goOnline();
  await callOf(second, "lease_renew", renewals + 1);
  interrupted.resolve(null);
  expect(second.machine.transfers).toEqual([]);
  renewal.resolve(null);
  expect((await settled(job_id)).last.result?.reason).toBe("completed");
  expect(second.machine.countOf("transfer.download")).toBe(4);
  expect(second.machine.transfers.filter((t) => t.operation === "GET").map((t) => t.status)).toEqual([503, 503, 200]);
});

test("a continuation that crashes gets the reply again, and one that is asked again asks again", async () => {
  const { admin, startWorker, create, settled } = await startWorld();
  const first = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  const asked = await settled(await create());
  await first.daemon.stop();
  const { job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  const second = await startWorker({ script: [jobRuns({ steps: [], end: crash }, { steps: [], end: asks })] });
  const { job, last } = await settled(job_id);
  expect(job.status).toBe("input_required");
  expect(second.machine.jobRunsOf(last.id).map(({ reply }) => reply?.text)).toEqual(["The first", "The first"]);
  expect((await admin.call("question_list", {})).items).toMatchObject([{ job_id }]);
});

test("the final message survives a takeover when it holds a line like a trailer", async () => {
  const message = `${MESSAGE}\n\nNirvana-Execution: quoted\n\nLast words`;
  const { startWorker, create, settled, lose } = await lostBeforePush({
    script: [jobRuns(WORK), publisherRuns({ steps: [session("p"), commits(message)], end: done() })],
  });
  const job = await create();
  await lose(job);
  await startWorker(NO_AGENT);
  expect((await settled(job)).last.result?.summary).toBe(message);
});
