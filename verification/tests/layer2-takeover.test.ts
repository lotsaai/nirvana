import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { branchName, gitRef } from "@nirvana/wire";
import type { JobId } from "@nirvana/wire";
import { type AgentStep, type FaultProxy, GitRemote, packCheckpoint } from "../src/index.ts";
import { gitBytes } from "../src/git.ts";
import { scratchDir, useCleanup } from "./helpers.ts";
import { startOf, upload, USAGE } from "./layer1-helpers.ts";
import {
  ASKED,
  asks,
  branchIn,
  checkpointOf,
  commits,
  done,
  jobRuns,
  linesIn,
  MAIN,
  MESSAGE,
  methodsOf,
  PUBLISH,
  publisherRuns,
  recordPushes,
  session,
  startWorld,
  textOf,
  until,
  WORK,
  type WorkerOptions,
  workspacedBin,
} from "./layer2-helpers.ts";

setDefaultTimeout(30_000);
const defer = useCleanup();
const NEVER = Promise.withResolvers<null>().promise;
/** A replacement runs no agent, unless it has to merge. */
const NO_AGENT: WorkerOptions = { script: [] };
const DRIVERS = [
  ["jj", "worktree"],
  ["worktree", "jj"],
] as const;

/** A worker that is lost as soon as the control plane has its checkpoint, before it pushes. */
async function lostBeforePush(options: WorkerOptions = {}) {
  const world = await startWorld(defer, { leaseTtlSeconds: 1 });
  const first = await world.startWorker(options);
  first.proxy.failNext("job_publishing", { kind: "hold_response", until: NEVER });
  const lose = async (job: JobId) => {
    await world.statusIs(job, "publishing");
    await first.daemon.kill();
    return world.executionOf(job);
  };
  return { ...world, first, lose };
}

test.each(DRIVERS)("work that was not pushed is taken from the bundle, as it is (%s to %s)", async (author, successor) => {
  const { remote, base, forge, startWorker, create, settled, first, lose } = await lostBeforePush({ workspaceDriver: author });
  const job = await create();
  const work = await lose(job);
  const branch = branchIn(work);
  expect(await remote.tip(branch)).toBeNull();
  const second = await startWorker({ ...NO_AGENT, workspaceDriver: successor });
  const { last } = await settled(job);

  expect(last.id).not.toBe(work.id);
  const tip = await remote.tip(branch);
  if (!tip || !last.pr) throw new Error("expected a commit and a pull request");
  const { bundle } = await checkpointOf(first, work.id);
  if (bundle.kind !== "present") throw new Error("expected a bundle");
  expect(await remote.verifyBundle({ bundle: bundle.bytes, base, branch, tip })).toEqual([tip]);
  expect((await remote.newestCommitOf(branch, work.id))?.id).toBe(tip);
  expect(last).toMatchObject({ branch, commit: tip });
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE, agent: "claude", agent_session_id: "session-1" });
  expect(await forge.pullRequest(last.pr)).toMatchObject({ body: MESSAGE, draft: false, base: MAIN });
  // It neither starts nor stores anything of its own.
  expect(methodsOf(second).filter((method) => method.startsWith("job_"))).toEqual(["job_finished"]);
  expect(second.proxy.transfers.map(({ operation, execution }) => [operation, execution])).toEqual([["GET", work.id]]);
});

test("work that was pushed is found by its trailer, below what others pushed later", async () => {
  const { remote, forge, startWorker, create, statusIs, settled, executionOf } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const first = await startWorker({ retryDelayMs: 2000 });
  forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const job = await create();
  await until("the pull request", () => (forge.calls.length > 0 ? true : null));
  await first.daemon.kill();
  const work = await executionOf(job);
  const branch = branchIn(work);
  const pushed = await remote.tip(branch);
  const later = await remote.pushCommit(branch, { message: "Emergency", files: { "e.txt": "e" } });
  await statusIs(job, "publishing");
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: pushed, result: { reason: "completed", summary: MESSAGE } });
  expect(await remote.tip(branch)).toBe(later);
  if (!last.pr) throw new Error("expected a pull request");
  expect(await forge.pullRequest(last.pr)).toMatchObject({ commit: later, body: MESSAGE });
});

test("work that was pushed is not pushed again", async () => {
  const { run, remote, forge, startWorker, create, statusIs, settled, executionOf } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const first = await startWorker({ retryDelayMs: 2000 });
  forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const job = await create();
  await until("the pull request", () => (forge.calls.length > 0 ? true : null));
  await first.daemon.kill();
  const pushed = await remote.tip(branchIn(await executionOf(job)));
  await remote.installHook("pre-receive", "exit 1");
  await statusIs(job, "publishing");
  const { gitConfig, pushes } = await recordPushes(run.dir);
  await startWorker({ ...NO_AGENT, gitConfig });
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: pushed, result: { reason: "completed", summary: MESSAGE } });
  expect(pushes()).toBe(0);
});

test("work that was merged before it was pushed is found by its newest commit", async () => {
  const { run, remote, forge, startWorker, create, statusIs, settled, executionOf } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const merged = `${MESSAGE}\n\nMerged`;
  const theirs = gitRef("refs/remotes/origin/feature");
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: merged, resolutions: { "work.txt": "both\n" } } };
  const script = [jobRuns(WORK), publisherRuns(PUBLISH, { steps: [session("m"), merge], end: done() })];
  const first = await startWorker({ retryDelayMs: 2000, script });
  const release = Promise.withResolvers<null>();
  first.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  forge.failNext({ method: "forge_update_pr", reason: "transient_error" });
  const job = await create({ target_pr });
  await first.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  await remote.pushCommit(branch, { message: "Theirs", files: { "work.txt": "theirs\n" } });
  release.resolve(null);
  await until("the update", () => (forge.calls.some(({ method }) => method === "forge_update_pr") ? true : null));
  await first.daemon.kill();

  const { id: work } = await executionOf(job);
  const [tip, ...others] = await remote.commits(branch);
  expect(tip?.executions).toEqual([work]);
  expect(others.filter(({ executions }) => executions.includes(work))).toHaveLength(1);
  await remote.installHook("pre-receive", "exit 1");
  await statusIs(job, "publishing");
  const { gitConfig, pushes } = await recordPushes(run.dir);
  await startWorker({ ...NO_AGENT, gitConfig });
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: tip?.id, pr: target_pr, result: { reason: "completed", summary: merged } });
  expect(pushes()).toBe(0);
});

test("a pull request that the lost worker has opened is reused", async () => {
  const { forge, startWorker, create, settled } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const first = await startWorker();
  first.proxy.failNext("job_finished", { kind: "hold_call", until: NEVER });
  const job = await create();
  await first.proxy.waitForCall("job_finished", { timeoutMs: 15_000 });
  await first.daemon.kill();
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_find_pr"]);
});

test.each(DRIVERS)("a competing push is merged by the replacement (%s to %s)", async (author, successor) => {
  const { remote, startWorker, create, settled, first, lose } = await lostBeforePush({ workspaceDriver: author });
  const job = await create();
  const work = await lose(job);
  const branch = branchIn(work);
  const competing = await remote.pushCommit(branch, { message: "Theirs", files: { "work.txt": "theirs\n" } });
  const merged = `${MESSAGE}\n\nMerged`;
  const merge: AgentStep = {
    kind: "merge",
    theirs: gitRef(`refs/remotes/origin/${branch}`),
    commit: { message: merged, resolutions: { "work.txt": "both\n" } },
  };
  const second = await startWorker({ workspaceDriver: successor, script: [publisherRuns({ steps: [session("m"), merge], end: done() })] });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed", summary: merged });
  const [tip] = await remote.commits(branch);
  expect(tip).toMatchObject({ id: last.commit, executions: [work.id] });
  expect(tip?.parents).toContain(competing);
  expect(textOf(await remote.readFile(branch, "work.txt"))).toBe("both\n");
  expect(second.runsOf("publishing", work.id)).toMatchObject([{ execution_id: last.id, work_execution_id: work.id, branch }]);
  expect(first.proxy.transfers).toHaveLength(1);
  expect(second.proxy.transfers.every(({ operation }) => operation === "GET")).toBe(true);
});

test("a merge by the replacement that restores a file which the lost work deleted is made again", async () => {
  const work = { ...WORK, steps: [...WORK.steps, { kind: "delete_file", path: "old.txt" } as const] };
  const { remote, startWorker, create, settled, lose } = await lostBeforePush({ script: [jobRuns(work), publisherRuns(PUBLISH)] });
  const job = await create();
  const branch = branchIn(await lose(job));
  await remote.pushCommit(branch, { message: "Theirs", files: { "t.txt": "t" } });
  const theirs = gitRef(`refs/remotes/origin/${branch}`);
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: "Merged", resolutions: {} } };
  const restore: AgentStep = { kind: "write_file", path: "old.txt", content: "old\n" };
  const wrong = { steps: [session("m"), merge, restore, commits("Restored")], end: done() };
  await startWorker({ script: [publisherRuns(wrong, { steps: [session("n"), merge], end: done() })] });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect(await remote.readFile(branch, "old.txt")).toBeNull();
});

test.each(["jj", "worktree"] as const)("a workspace whose creation was interrupted is made again (%s)", async (workspaceDriver) => {
  const { run, remote, startWorker, create, settled, lose } = await lostBeforePush();
  const job = await create();
  const branch = branchIn(await lose(job));
  await remote.pushCommit(branch, { message: "Theirs", files: { "work.txt": "theirs\n" } });

  // The first command that would make a workspace hangs, after it has left something behind.
  const [bin, waiting] = [join(run.dir, "bin"), join(run.dir, "waiting")];
  const [tool, creation] = workspaceDriver === "jj" ? ["jj", "git init"] : ["git", "worktree add"];
  const real = Bun.which(tool);
  if (!real) throw new Error(`there is no ${tool}`);
  await mkdir(bin);
  const partial = `for path; do case "$path" in */workspace) mkdir -p "$path" && echo x > "$path/partial";; esac; done`;
  const shim = `case " $* " in *" ${creation} "*) if mkdir '${waiting}' 2> /dev/null; then ${partial}; exec sleep 600; fi;; esac`;
  await writeFile(join(bin, tool), `#!/bin/sh\n${shim}\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const { PATH } = process.env;
  defer(() => {
    process.env.PATH = PATH;
  });
  process.env.PATH = `${bin}:${PATH}`;

  const merged = `${MESSAGE}\n\nMerged`;
  const theirs = gitRef(`refs/remotes/origin/${branch}`);
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: merged, resolutions: { "work.txt": "both\n" } } };
  const second = await startWorker({ workspaceDriver, script: [publisherRuns({ steps: [session("m"), merge], end: done() })] });
  await until("the workspace", () => (existsSync(waiting) ? true : null));
  await second.daemon.kill();
  await second.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "completed", summary: merged });
  expect(textOf(await remote.readFile(branch, "work.txt"))).toBe("both\n");
  expect(await remote.readFile(branch, "partial")).toBeNull();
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
  expect(await forge.pullRequest(last.pr)).toMatchObject({ draft: true, body: MESSAGE });
});

test("a target pull request is updated by the replacement", async () => {
  const { remote, forge, startWorker, create, settled, lose } = await lostBeforePush();
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: branchName("release"), commit, draft: true });
  const job = await create({ target_pr });
  await lose(job);
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last).toMatchObject({ pr: target_pr, branch });
  expect(await forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: MESSAGE, commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_read_pr", "forge_update_pr"]);
});

test("a target pull request is updated by the replacement also when there is nothing to push", async () => {
  const { run, remote, forge, startWorker, create, settled, lose } = await lostBeforePush({
    script: [jobRuns({ steps: [session()], end: done("Nothing") })],
  });
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit, draft: true });
  const job = await create({ target_pr });
  await lose(job);
  const { gitConfig, pushes } = await recordPushes(run.dir);
  await startWorker({ ...NO_AGENT, gitConfig });
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: null, pr: target_pr, result: { reason: "completed", summary: "Nothing" } });
  expect(await forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: "Nothing", commit });
  expect(await remote.tip(branch)).toBe(commit);
  expect(pushes()).toBe(0);
});

test("a download is retried with a fresh URL, and a restarted replacement goes on", async () => {
  const { startWorker, create, settled, lose, forge } = await lostBeforePush();
  const job = await create();
  await lose(job);
  const faults = (proxy: FaultProxy) => {
    proxy.failTransfers("GET", 403, 503, "abort");
    proxy.failNext("job_finished", { kind: "hold_call", until: NEVER });
  };
  const second = await startWorker({ ...NO_AGENT, faults });
  await second.proxy.waitForCall("job_finished", { timeoutMs: 15_000 });
  await second.daemon.kill();
  await second.daemon.restart();
  const { last, executions } = await settled(job);
  expect(last.result?.reason).toBe("completed");
  expect(executions).toHaveLength(2);
  expect(second.proxy.transfers.slice(0, 4).map(({ status }) => status)).toEqual([403, 503, "abort", 200]);
  expect(forge.calls.filter(({ method }) => method === "forge_create_pr")).toHaveLength(1);
});

test.each([
  ["fails for good", 12, 503],
  ["is refused", 1, 400],
] as const)("a download that %s fails the job", async (_name, times, status) => {
  const { remote, startWorker, create, settled, lose } = await lostBeforePush();
  const job = await create();
  await lose(job);
  const faults = (proxy: FaultProxy) => proxy.failTransfers("GET", ...Array.from({ length: times }, () => status));
  const second = await startWorker({ ...NO_AGENT, retryDelayMs: 5, faults });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", agent: "claude", summary: expect.stringContaining(`HTTP ${status}`) });
  expect(second.proxy.transfers).toHaveLength(times);
  expect(second.proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
  expect(await remote.branches()).toEqual([MAIN]);
});

test("the retries of a takeover are counted over a restart, although its download succeeds again", async () => {
  const { run, startWorker, create, settled, lose } = await lostBeforePush();
  const job = await create();
  await lose(job);
  // Git runs this instead of what sends the objects of the repository, so no mirror comes about.
  const [hook, log] = [join(run.dir, "refuse"), join(run.dir, "fetches")];
  writeFileSync(hook, `#!/bin/sh\necho fetch >> '${log}'\nexit 1\n`, { mode: 0o755 });
  const second = await startWorker({ ...NO_AGENT, retryDelayMs: 300, gitConfig: `[uploadpack]\n\tpackObjectsHook = ${hook}\n` });
  await until("the second failure", () => (linesIn(log) === 2 ? true : null));
  await Bun.sleep(150);
  await second.daemon.kill();
  await second.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("fetch") });
  expect(linesIn(log)).toBe(4);
  expect(second.proxy.transfers.map(({ operation, status }) => [operation, status])).toEqual([
    ["GET", 200],
    ["GET", 200],
  ]);
});

test("a final message that was pushed and cannot be reported fails the job, and opens no pull request", async () => {
  const { remote, forge, startWorker, create, settled, lose } = await lostBeforePush();
  const job = await create();
  const work = await lose(job);
  const message = `${"x".repeat(9 * 1024 ** 2)}\n\nNirvana-Execution: ${work.id}\n`;
  await remote.pushCommit(branchIn(work), { message, files: { "work.txt": "work\n" } });
  const second = await startWorker({ ...NO_AGENT, httpTimeoutMs: 10_000 });
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(second.proxy.callsOf("job_finished").map(({ refusal }) => refusal)).toEqual([null]);
  expect(forge.calls).toEqual([]);
});

/**
 * The next worker writes the most memory that it has had when it ends. Its parent could not tell: what a system reports of
 * a child includes the children of that, and so the agent, which has the whole file in memory. The small process in
 * between is there because on Linux a process starts with the peak of the one that started it, and this one is large.
 */
async function measureNextWorker(): Promise<() => number> {
  const dir = await scratchDir(defer);
  const [wrapper, preload, peak] = [join(dir, "measured.ts"), join(dir, "preload.ts"), join(dir, "peak")];
  const report = [
    'import { writeFileSync } from "node:fs";',
    "// Not for what the worker starts.",
    "delete process.env.BUN_OPTIONS;",
    `process.on("exit", () => writeFileSync(${JSON.stringify(peak)}, String(process.resourceUsage().maxRSS / 1024)));`,
  ];
  const lines = [
    "#!/usr/bin/env bun",
    `const env = { ...process.env, BUN_OPTIONS: ${JSON.stringify(`--preload=${preload}`)} };`,
    `const worker = Bun.spawn([${JSON.stringify(workspacedBin())}], { env, stdio: ["ignore", "inherit", "inherit"] });`,
    'process.on("SIGTERM", () => worker.kill("SIGTERM"));',
    "process.exit(await worker.exited);",
  ];
  await writeFile(preload, `${report.join("\n")}\n`);
  await writeFile(wrapper, `${lines.join("\n")}\n`, { mode: 0o755 });
  const { WORKSPACED_BIN } = process.env;
  const restore = () => {
    if (WORKSPACED_BIN === undefined) delete process.env.WORKSPACED_BIN;
    else process.env.WORKSPACED_BIN = WORKSPACED_BIN;
  };
  defer(restore);
  process.env.WORKSPACED_BIN = wrapper;
  return () => {
    restore();
    return Number(readFileSync(peak, "utf8"));
  };
}

/** The most memory, in MiB, of the worker that uploads a checkpoint of this size, and of the one that downloads it. */
async function peaksWith(mib: number): Promise<{ readonly upload: number; readonly download: number }> {
  const uploadPeak = await measureNextWorker();
  const { startWorker, create, statusIs, settled, first } = await lostBeforePush({
    httpTimeoutMs: 10_000,
    script: [jobRuns({ steps: [session(), { kind: "write_random", path: "big.bin", mib }], end: done() }), publisherRuns(PUBLISH)],
  });
  const job = await create(undefined, { idle_timeout: 60 });
  await first.proxy.waitForCall("job_publishing", { timeoutMs: 60_000 });
  await statusIs(job, "publishing");
  await first.daemon.stop(20_000);
  const upload = uploadPeak();

  const downloadPeak = await measureNextWorker();
  const second = await startWorker({ ...NO_AGENT, httpTimeoutMs: 10_000 });
  const { last } = await settled(job, 60_000);
  expect(last.result?.reason).toBe("completed");
  expect(second.proxy.transfers).toMatchObject([{ operation: "GET", status: 200 }]);
  await second.daemon.stop(20_000);
  return { upload, download: downloadPeak() };
}

test("a large checkpoint does not have to fit in the memory of either worker", async () => {
  const mib = 160;
  const [small, large] = [await peaksWith(1), await peaksWith(mib)];
  // Less than one copy. What the streams need does not depend on the size.
  expect(large.upload - small.upload).toBeLessThan(mib * 0.9);
  expect(large.download - small.download).toBeLessThan(mib * 0.9);
}, 180_000);

test("a bundle whose base is nowhere fails the job", async () => {
  const { run, remote, startWorker, joinByHand, create, settled } = await startWorld(defer, { leaseTtlSeconds: 1 });
  const elsewhere = join(run.dir, "elsewhere");
  const other = await GitRemote.create(elsewhere);
  const base = await other.seed({ "x.txt": "x" });
  const job = await create();
  const author = await joinByHand();
  const grant = await author.claimOne();
  const start = startOf(grant);
  const { branch } = start.workspace;
  await other.pushCommit(branch, { message: `Work\n\nNirvana-Execution: ${grant.execution_id}\n`, files: { "y.txt": "y" } });
  const bytes = await gitBytes(join(elsewhere, "remote.git"), ["bundle", "create", "--quiet", "-", `${base}..refs/heads/${branch}`]);
  await author.socket.call("job_started", { ...start, workspace: { ...start.workspace, baseSha: base } });
  const end = { kind: "completed", summary: "Work", usage: USAGE } as const;
  const result = { agent: "claude", agent_session_id: start.agent_session_id, end };
  const archive = await packCheckpoint({ transcript: new Map(), base, result, bundle: { kind: "present", bytes } });
  expect(await upload(grant.checkpoint_upload, archive)).toBe(200);
  await author.publish(grant);
  await startWorker(NO_AGENT);
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining(base) });
  expect(await remote.branches()).toEqual([MAIN]);
});

const CONTINUED = [
  jobRuns({ steps: [{ kind: "write_file", path: "more.txt", content: "more\n" }], end: done("Both done") }),
  publisherRuns(PUBLISH),
];

test.each(DRIVERS)("a reply continues the session on another worker, on the same pull request (%s to %s)", async (author, successor) => {
  const { admin, remote, forge, startWorker, create, settled } = await startWorld(defer);
  const first = await startWorker({ workspaceDriver: author, script: [jobRuns({ ...WORK, end: asks }), publisherRuns(PUBLISH)] });
  const asked = await settled(await create());
  await first.daemon.stop();
  const { pr, commit, branch } = asked.last;
  if (!pr || !commit || !branch) throw new Error("expected a draft");
  const { reply_id, job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });

  const faults = (proxy: FaultProxy) => proxy.failTransfers("GET", 403);
  const second = await startWorker({ workspaceDriver: successor, script: CONTINUED, faults });
  const { last } = await settled(job_id);
  expect(last).toMatchObject({ pr, branch, workspace: { baseSha: commit, branch }, agent_session_id: "session-1" });
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE });
  expect(second.runsOf("job", last.id)).toMatchObject([
    { mode: "resume", session_id: "session-1", agent: "claude", reply: { question_id: "question-1", reply_id, text: "The first" } },
  ]);
  expect((await remote.commits(branch))[0]).toMatchObject({ parents: [commit], executions: [last.id] });
  expect(textOf(await remote.readFile(branch, "work.txt"))).toBe("work\n");
  expect(await forge.pullRequest(pr)).toMatchObject({ draft: false, body: MESSAGE, commit: last.commit });
  // The transcript goes on where that of the question ended.
  expect([...(await checkpointOf(second, last.id)).transcript.values()].map((bytes) => textOf(bytes))).toEqual([
    expect.stringMatching(/session_started.*question.*Both done/su),
  ]);
});

test("a continuation without a pull request starts at the base, and opens one", async () => {
  const { admin, remote, base, startWorker, create, settled } = await startWorld(defer);
  const first = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  const asked = await settled(await create());
  await first.daemon.stop();
  expect(asked.last.pr).toBeNull();
  const { job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  await startWorker({ script: CONTINUED });
  const { last } = await settled(job_id);
  expect(last.pr).not.toBeNull();
  expect((await remote.commits(branchIn(last)))[0]?.parents).toEqual([base]);
});

test("a continuation whose transcript cannot be downloaded fails, and can be resumed again", async () => {
  const { admin, startWorker, create, settled } = await startWorld(defer);
  const script = [jobRuns({ steps: [session()], end: asks })];
  const first = await startWorker({ script });
  const asked = await settled(await create());
  await first.daemon.stop();
  const { job_id, reply_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  const second = await startWorker({ script: CONTINUED, faults: (proxy) => proxy.failTransfers("GET", 503, 503, 503) });
  const { last } = await settled(job_id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("download") });
  expect(second.runsOf("job", last.id)).toEqual([]);
  const again = await settled((await admin.call("reply_resume", { reply_id })).job_id);
  expect(again.last.result?.reason).toBe("completed");
});

test("a download that was cut short by a lost connection goes on after the next renewal", async () => {
  const { admin, startWorker, create, settled } = await startWorld(defer, { leaseTtlSeconds: 5 });
  const first = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  const asked = await settled(await create());
  await first.daemon.stop();
  const second = await startWorker({ script: CONTINUED, retryDelayMs: 300 });
  second.proxy.failTransfers("GET", 503);
  const { job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  await second.proxy.waitForTransfer("GET");
  await second.proxy.goOffline();
  await Bun.sleep(1500);
  second.proxy.goOnline();
  expect((await settled(job_id)).last.result?.reason).toBe("completed");
  const [refused, accepted] = second.proxy.transfers;
  expect([refused?.status, accepted?.status]).toEqual([503, 200]);
  expect(accepted?.url).not.toBe(refused?.url);
});

test("a continuation that crashes gets the reply again, and one that is asked again asks again", async () => {
  const { admin, startWorker, create, settled } = await startWorld(defer);
  const first = await startWorker({ script: [jobRuns({ steps: [session()], end: asks })] });
  const asked = await settled(await create());
  await first.daemon.stop();
  const { job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: "The first" });
  const second = await startWorker({ script: [jobRuns({ steps: [], end: { kind: "sigkill" } }, { steps: [], end: asks })] });
  const { job, last } = await settled(job_id);
  expect(job.status).toBe("input_required");
  expect(second.runsOf("job", last.id).map(({ reply }) => reply?.text)).toEqual(["The first", "The first"]);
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
