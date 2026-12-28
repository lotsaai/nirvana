import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { branchName, gitRef, pullRequestUrl } from "@nirvana/wire";
import type { JobId } from "@nirvana/wire";
import type { AgentRun, AgentStep } from "../src/index.ts";
import { TAGS, useCleanup } from "./helpers.ts";
import { only } from "./layer1-helpers.ts";
import {
  ASKED,
  asks,
  branchIn,
  checkpointOf,
  commits,
  done,
  eventsOf,
  expectCleaned,
  fails,
  jobRuns,
  MAIN,
  MESSAGE,
  methodsOf,
  PUBLISH,
  publisherRuns,
  recordPushes,
  SCRIPT,
  session,
  startWorld,
  textOf,
  until,
  WORK,
  writes,
} from "./layer2-helpers.ts";

setDefaultTimeout(30_000);
const defer = useCleanup();
const DRIVERS = ["jj", "worktree"] as const;
const NOTHING: AgentRun = { steps: [session()], end: done("Nothing to do") };
const again = (...steps: readonly AgentStep[]): AgentRun => ({ steps: [session("publisher-2"), ...steps], end: done() });

test.each(DRIVERS)("work is committed, stored, pushed and opened as a pull request (%s)", async (workspaceDriver) => {
  const { run, remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  const binary = "\u0000\u0001\r\n";
  const steps: AgentStep[] = [
    ...WORK.steps,
    writes("data.bin", binary),
    writes("debug.log", "ignored"),
    { kind: "delete_file", path: "old.txt" },
  ];
  const worker = await startWorker({ workspaceDriver, script: [jobRuns({ steps, end: done() }), publisherRuns(PUBLISH)] });
  const { job, last } = await settled(await create());
  const { branch } = last.workspace ?? {};
  if (!branch) throw new Error("expected a workspace");

  expect(job.status).toBe("completed");
  const commit = only((await remote.commits(branch)).filter(({ id }) => id !== base));
  expect(commit).toMatchObject({ parents: [base], executions: [last.id], message: `${MESSAGE}\n\nNirvana-Execution: ${last.id}\n` });
  expect(commit.author).toBe("Verification Worker <worker@example.test>");
  expect([await remote.readFile(branch, "old.txt"), await remote.readFile(branch, "debug.log")]).toEqual([null, null]);
  expect(textOf(await remote.readFile(branch, "work.txt"))).toBe("work\n");
  expect(textOf(await remote.readFile(branch, "data.bin"))).toBe(binary);

  if (!last.pr) throw new Error("expected a pull request");
  expect(await forge.pullRequest(last.pr)).toMatchObject({ branch, base: MAIN, draft: false, body: MESSAGE, commit: commit.id });
  // The answer of the forge is enough: it is not asked again.
  expect(forge.calls).toMatchObject([{ method: "forge_create_pr", params: { title: "Title" } }]);
  expect(last).toMatchObject({ commit: commit.id, workspace: { driver: workspaceDriver, baseSha: base, baseRef: "main" } });
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE, agent: "claude", agent_session_id: "session-1" });

  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ base, result: { agent: "claude", agent_session_id: "session-1", end: { kind: "completed" } } });
  expect([...stored.transcript.keys()]).toEqual(["session-1.jsonl"]);
  if (stored.bundle.kind !== "present") throw new Error("expected a bundle");
  expect(await remote.verifyBundle({ bundle: stored.bundle.bytes, base, branch, tip: commit.id })).toEqual([commit.id]);
  const reports = methodsOf(worker).filter((method) => method.startsWith("job_"));
  expect(reports).toEqual(["job_started", "job_publishing", "job_finished"]);
  expect(only(worker.runsOf("publishing", last.id))).toMatchObject({
    role: "publishing",
    work_execution_id: last.id,
    execution_id: last.id,
    branch,
    agent: "claude",
  });
  await expectCleaned(run, worker, last.id);
});

test.each(DRIVERS)("without changes nothing is committed, and there is no pull request (%s)", async (workspaceDriver) => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ workspaceDriver, script: [jobRuns(NOTHING)] });
  const { last } = await settled(await create());
  expect(last).toMatchObject({ commit: null, pr: null, result: { reason: "completed", summary: "Nothing to do" } });
  expect((await checkpointOf(worker, last.id)).bundle).toEqual({ kind: "empty" });
  expect(await remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
});

test("a target pull request is worked on and updated, and keeps its base", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature/x");
  const tip = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: branchName("release"), commit: tip, draft: true });
  await startWorker();
  const { last } = await settled(await create({ target_pr }));
  expect(last).toMatchObject({ branch, pr: target_pr, workspace: { branch, baseSha: tip }, result: { reason: "completed" } });
  expect((await remote.commits(branch))[0]?.parents).toEqual([tip]);
  expect(await forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: MESSAGE, base: "release", commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_read_pr", "forge_update_pr"]);
});

test("a target pull request gets the final message also without changes", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit, draft: true });
  await startWorker({ script: [jobRuns(NOTHING)] });
  const { last } = await settled(await create({ target_pr }));
  expect(last).toMatchObject({ commit: null, pr: target_pr });
  expect(await forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: "Nothing to do", commit });
});

test("a question publishes the work so far as a draft", async () => {
  const { admin, remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns({ ...WORK, end: asks }), publisherRuns(PUBLISH)] });
  const { job, last } = await settled(await create());
  expect(job.status).toBe("input_required");
  expect(last.result).toMatchObject({
    summary: ASKED,
    question: { id: "question-1", text: ASKED, commit: last.commit, execution_id: last.id },
  });
  if (!last.pr || !last.branch) throw new Error("expected a pull request");
  expect(await forge.pullRequest(last.pr)).toMatchObject({ draft: true, body: MESSAGE });
  expect((await remote.commits(last.branch))[0]?.parents).toEqual([base]);
  expect((await admin.call("comment_list", { job_id: job.id })).items).toMatchObject([{ author: "agent", text: ASKED }]);
  expect((await checkpointOf(worker, last.id)).result?.end).toMatchObject({ kind: "question", id: "question-1", text: ASKED });
});

const violations: [string, AgentRun][] = [
  ["leaves a file uncommitted", { steps: [session("p"), commits("Wrong"), writes("left.txt", "x")], end: done() }],
  ["deletes a file", { steps: [session("p"), { kind: "delete_file", path: "a.txt" }, commits("Wrong")], end: done() }],
  [
    "deletes a file of the job agent",
    { steps: [session("p"), { kind: "delete_file", path: "work.txt" }, writes("x", "x"), commits("Wrong")], end: done() },
  ],
  ["leaves out the trailer", { steps: [session("p"), { kind: "commit", message: "Wrong", trailer: false }], end: done() }],
  ["commits nothing", { steps: [session("p")], end: done() }],
  ["ends with an error", { steps: [session("p")], end: fails("No credit") }],
  ["asks a question", { steps: [session("p")], end: asks }],
];

test.each(DRIVERS.flatMap((driver) => violations.map(([name, run]) => [driver, name, run] as const)))(
  "%s: a publishing agent that %s is run again on the work as it was",
  async (workspaceDriver, _name, wrong) => {
    const { remote, base, startWorker, create, settled } = await startWorld(defer);
    const worker = await startWorker({ workspaceDriver, script: [jobRuns(WORK), publisherRuns(wrong, again(commits()))] });
    const { last } = await settled(await create());
    expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE });
    if (!last.branch) throw new Error("expected a branch");
    const commit = only((await remote.commits(last.branch)).filter(({ id }) => id !== base));
    expect(commit.parents).toEqual([base]);
    expect(textOf(await remote.readFile(last.branch, "work.txt"))).toBe("work\n");
    expect(textOf(await remote.readFile(last.branch, "a.txt"))).toBe("base\n");
    expect(await remote.readFile(last.branch, "left.txt")).toBeNull();
    expect(worker.runsOf("publishing", last.id).map(({ mode }) => mode)).toEqual(["start", "start"]);
  },
);

test.each(DRIVERS)("a publishing agent that restores a file which the job agent deleted is run again (%s)", async (workspaceDriver) => {
  const { remote, base, startWorker, create, settled } = await startWorld(defer);
  const job = { steps: [...WORK.steps, { kind: "delete_file", path: "old.txt" } as const], end: done() };
  const restores = { steps: [session("p"), writes("old.txt", "old\n"), commits("Restored")], end: done() };
  const worker = await startWorker({ workspaceDriver, script: [jobRuns(job), publisherRuns(restores, again(commits()))] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE });
  const commit = only((await remote.commits(branchIn(last))).filter(({ id }) => id !== base));
  expect(await remote.readFile(commit.id, "old.txt")).toBeNull();
  expect(textOf(await remote.readFile(commit.id, "work.txt"))).toBe("work\n");
  expect(worker.runsOf("publishing", last.id)).toHaveLength(2);
});

const LEAVES_FILE: AgentRun = { steps: [session("p"), commits(), writes("left.txt", "x")], end: done() };
const WRONG = publisherRuns(LEAVES_FILE, LEAVES_FILE, LEAVES_FILE, LEAVES_FILE);
const USAGE_STEP: AgentStep = { kind: "emit", event: { type: "usage", input_tokens: 3, output_tokens: 2 } };

test.each([
  ["completed its work", done(), "result"],
  ["asked a question", asks, "question"],
] as const)(
  "work that cannot be published fails the job, and only the transcript is kept, when the agent has %s",
  async (_name, end, lastEvent) => {
    const { admin, remote, base, forge, startWorker, create, settled } = await startWorld(defer);
    const worker = await startWorker({ script: [jobRuns({ steps: [...WORK.steps, USAGE_STEP], end }), WRONG] });
    const { job, last } = await settled(await create());
    expect(job.status).toBe("failed");
    expect(last.result).toMatchObject({
      reason: "failed",
      summary: expect.stringContaining("left.txt"),
      usage: { input_tokens: 3, output_tokens: 2 },
    });
    expect(last.result).not.toHaveProperty("question");
    expect((await admin.call("question_list", {})).items).toEqual([]);
    expect(worker.runsOf("publishing", last.id)).toHaveLength(4);
    expect(await remote.branches()).toEqual([MAIN]);
    expect(forge.calls).toEqual([]);
    const stored = await checkpointOf(worker, last.id);
    expect(stored).toMatchObject({ base, bundle: { kind: "absent" }, result: null });
    expect([...stored.transcript.keys()]).toEqual(["session-1.jsonl"]);
    expect(eventsOf(stored)).toEqual(["status", lastEvent]);
  },
);

test("work that cannot be published fails the job for that reason, also when the transcript cannot be stored", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ script: [jobRuns(WORK), WRONG] });
  worker.proxy.failTransfers("PUT", 503, 503, 503);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("left.txt") });
  expect(worker.proxy.transfers.map(({ status }) => status)).toEqual([503, 503, 503]);
});

test.each([
  ["the push", asks, "question"],
  ["the push", done(), "completed"],
  ["the pull request", done(), "completed"],
] as const)("a failure of %s leaves the checkpoint of the work as it was uploaded (%#)", async (failing, end, kind) => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  if (failing === "the push") await remote.installHook("pre-receive", "exit 1");
  else for (let time = 0; time < 4; time += 1) forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const worker = await startWorker({ script: [jobRuns({ ...WORK, end }), publisherRuns(PUBLISH)] });
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create();
  const { params } = await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const uploaded = Bun.hash(worker.proxy.uploaded(params.execution_id));
  release.resolve(null);
  const { job, last } = await settled(id);
  expect(job.status).toBe("failed");
  expect(last.result).not.toHaveProperty("question");
  expect(worker.proxy.transfers).toMatchObject([{ operation: "PUT", status: 200 }]);
  expect(Bun.hash(worker.proxy.uploaded(last.id))).toBe(uploaded);
  expect(await checkpointOf(worker, last.id)).toMatchObject({ bundle: { kind: "present" }, result: { end: { kind } } });
});

test("an expired upload URL is replaced once, and other failures are retried", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker();
  worker.proxy.failTransfers("PUT", 403, 503, "abort");
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  const { transfers } = worker.proxy;
  expect(transfers.map(({ status }) => status)).toEqual([403, 503, "abort", 200]);
  const [refused, ...later] = transfers.map(({ url }) => url);
  expect(later).not.toContain(refused);
  expect(worker.proxy.callsOf("job_publishing")).toHaveLength(1);
});

test("a transcript whose upload was cut short by a lost connection is stored after the next renewal", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ retryDelayMs: 300, script: [jobRuns({ steps: [session()], end: fails("Out of credit") })] });
  worker.proxy.failTransfers("PUT", 503);
  const job = await create();
  await worker.proxy.waitForTransfer("PUT");
  await worker.proxy.goOffline();
  await Bun.sleep(1500);
  await worker.proxy.goOnline();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit" });
  const { transfers } = worker.proxy;
  expect(transfers.map(({ status }) => status)).toEqual([503, 200]);
  expect(transfers[1]?.url).not.toBe(transfers[0]?.url);
});

test("a summary of 5 MiB is reported, and a question of that size is not", async () => {
  const text = "x".repeat(5 * 1024 ** 2);
  const question: AgentRun["end"] = {
    kind: "emit",
    event: { type: "question", question_id: "q", questions: [{ text }] },
  };
  const { startWorker, create, settled } = await startWorld(defer);
  const long = await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns({ steps: [session()], end: done(text) })] });
  const { last } = await settled(await create());
  expect([last.result?.reason, last.result?.summary.length]).toEqual(["completed", text.length]);
  await long.daemon.stop();

  const worker = await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns({ steps: [session()], end: question })] });
  const asked = await settled(await create());
  expect(asked.last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(worker.proxy.callsOf("job_publishing")).toEqual([]);
});

test("a final message that cannot be reported is refused before anything is published", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const long = again(commits("x".repeat(9 * 1024 ** 2)));
  const worker = await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns(WORK), publisherRuns(long, long, long, long)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(worker.proxy.callsOf("job_publishing")).toEqual([]);
  expect(await remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
});

test("a final message that just fits into the result is published", async () => {
  const { forge, startWorker, create, settled } = await startWorld(defer);
  // What is around it takes about 500 bytes.
  const message = "x".repeat(8 * 1024 ** 2 - 1200);
  await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns(WORK), publisherRuns(again(commits(message)))] });
  const { last } = await settled(await create());
  expect([last.result?.reason, last.result?.summary.length]).toEqual(["completed", message.length]);
  expect(forge.calls).toHaveLength(1);
});

test("a pull request whose address does not fit into the result fails the job", async () => {
  const { forge, startWorker, create, settled } = await startWorld(defer);
  forge.alterNext("forge_create_pr", { url: pullRequestUrl(`https://forge.test/${"x".repeat(9 * 1024 ** 2)}`) });
  const { proxy } = await startWorker({ httpTimeoutMs: 10_000 });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(proxy.callsOf("job_finished").map(({ refusal }) => refusal)).toEqual([null]);
});

test("an upload that fails for good fails the job, on the same connection", async () => {
  const { remote, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ retryDelayMs: 5 });
  // Three retries of three attempts each, and then the transcript.
  worker.proxy.failTransfers("PUT", ...Array.from({ length: 15 }, () => 503 as const));
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("HTTP 503") });
  expect(worker.proxy.transfers).toHaveLength(15);
  expect(worker.proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
  expect(worker.proxy.callsOf("job_publishing")).toEqual([]);
  expect(await remote.branches()).toEqual([MAIN]);
});

test("an upload that is refused is not repeated", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker();
  worker.proxy.failTransfers("PUT", 400);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("HTTP 400") });
  // The second one keeps the transcript.
  expect(worker.proxy.transfers.map(({ status }) => status)).toEqual([400, 200]);
  expect((await checkpointOf(worker, last.id)).bundle).toEqual({ kind: "absent" });
});

test.each(DRIVERS)("a competing push is merged, without a second checkpoint (%s)", async (workspaceDriver) => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const before = await remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n", "gone.txt": "g" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit: before });
  const theirs = gitRef("refs/remotes/origin/feature");
  const merged = `${MESSAGE}\n\nMerged`;
  const merge = (resolved: boolean): AgentStep => ({
    kind: "merge",
    theirs,
    commit: resolved ? { message: merged, resolutions: { "a.txt": "both\n" } } : null,
  });
  const job = { steps: [session(), writes("a.txt", "ours\n")], end: done() };
  const worker = await startWorker({
    workspaceDriver,
    script: [jobRuns(job), publisherRuns(PUBLISH, again(merge(false)), again(merge(true)))],
  });
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  // They delete a file too, which is no deletion of the publishing agent.
  const competing = await remote.pushCommit(branch, {
    message: "Theirs",
    files: { "a.txt": "theirs\n", "t.txt": "t" },
    deletes: ["gone.txt"],
  });
  release.resolve(null);

  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "completed", summary: merged });
  const [tip, ...others] = await remote.commits(branch);
  expect(tip).toMatchObject({ id: last.commit, executions: [last.id] });
  expect(tip?.parents).toHaveLength(2);
  expect(tip?.parents).toContain(competing);
  expect(others.filter(({ executions }) => executions.includes(last.id))).toHaveLength(1);
  expect(textOf(await remote.readFile(branch, "a.txt"))).toBe("both\n");
  expect(await remote.readFile(branch, "gone.txt")).toBeNull();
  expect(await forge.pullRequest(target_pr)).toMatchObject({ body: merged, commit: last.commit });
  expect(worker.runsOf("publishing", last.id)).toHaveLength(3);
  expect(worker.proxy.transfers).toHaveLength(1);
  expect(worker.proxy.callsOf("job_publishing")).toHaveLength(1);
});

test("a merge that loses a file of the other side is not pushed", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const theirs = gitRef("refs/remotes/origin/feature");
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: MESSAGE, resolutions: { "a.txt": "both\n" } } };
  const loses = again(merge, { kind: "delete_file", path: "t.txt" }, commits("Lost"));
  const job = { steps: [session(), writes("a.txt", "ours\n")], end: done() };
  const worker = await startWorker({ script: [jobRuns(job), publisherRuns(PUBLISH, loses, loses, loses, loses)] });
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const competing = await remote.pushCommit(branch, { message: "Theirs", files: { "a.txt": "theirs\n", "t.txt": "t" } });
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("t.txt") });
  expect(await remote.tip(branch)).toBe(competing);
});

/** Has work that deletes `old.txt` meet this change of someone else, and these merges. */
async function mergeAfterDeletion(workspaceDriver: "jj" | "worktree", files: Record<string, string>, ...merges: readonly AgentRun[]) {
  const world = await startWorld(defer);
  const { remote, forge, startWorker, create, settled } = world;
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const work = { ...WORK, steps: [...WORK.steps, { kind: "delete_file", path: "old.txt" } as const] };
  const worker = await startWorker({ workspaceDriver, script: [jobRuns(work), publisherRuns(PUBLISH, ...merges)] });
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  await remote.pushCommit(branch, { message: "Theirs", files });
  release.resolve(null);
  const { last } = await settled(id);
  return { last, runs: worker.runsOf("publishing", last.id).length, old: textOf(await remote.readFile(branch, "old.txt")) };
}
const mergeOf = (resolutions: Record<string, string>): AgentStep => ({
  kind: "merge",
  theirs: gitRef("refs/remotes/origin/feature"),
  commit: { message: "Merged", resolutions },
});

test.each(DRIVERS)("a merge that restores a file which the job agent deleted is made again (%s)", async (driver) => {
  const restores = again(mergeOf({}), writes("old.txt", "old\n"), commits("Restored"));
  const { last, runs, old } = await mergeAfterDeletion(driver, { "t.txt": "t" }, restores, again(mergeOf({})));
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect([runs, old]).toEqual([3, null]);
});

test.each(DRIVERS)("a merge may keep a deleted file that someone else has changed (%s)", async (driver) => {
  const { last, runs, old } = await mergeAfterDeletion(driver, { "old.txt": "theirs\n" }, again(mergeOf({ "old.txt": "theirs\n" })));
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect([runs, old]).toEqual([2, "theirs\n"]);
});

test("a merge that succeeds starts the count of retries again", async () => {
  const { run, remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const merge = (message: string): AgentRun =>
    again({ kind: "merge", theirs: gitRef("refs/remotes/origin/feature"), commit: { message, resolutions: {} } });
  const publisher = publisherRuns(PUBLISH, again(), again(), merge("First"), again(), again(), merge("Second"));
  const { gitConfig, pushes } = await recordPushes(run.dir);
  const worker = await startWorker({ retryDelayMs: 5, gitConfig, script: [jobRuns(WORK), publisher] });
  // The first push that the remote sees waits, until someone else has pushed.
  const [waiting, go] = [join(run.dir, "waiting"), join(run.dir, "go")];
  await remote.installHook("pre-receive", `touch '${waiting}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done`);
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const one = await remote.pushCommit(branch, { message: "One", files: { "one.txt": "1" } });
  release.resolve(null);
  await until("the first push", () => (existsSync(waiting) ? true : null));
  const two = await remote.pushCommit(branch, { message: "Two", files: { "two.txt": "2" } });
  writeFileSync(go, "");

  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "completed", summary: "Second" });
  expect(worker.runsOf("publishing", last.id)).toHaveLength(7);
  // One before each merge, and none after a merge that failed.
  expect(pushes()).toBe(3);
  expect((await remote.commits(branch)).map((entry) => entry.id)).toEqual(expect.arrayContaining([one, two]));
});

test("a merge that was failing goes on after a restart, without another push before it", async () => {
  const { run, remote, forge, startWorker, create, settled, executionOf } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const { gitConfig, pushes } = await recordPushes(run.dir);
  const wrong = again();
  const script = [jobRuns(WORK), publisherRuns(PUBLISH, wrong, wrong, wrong, wrong)];
  const worker = await startWorker({ retryDelayMs: 300, gitConfig, script });
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  await remote.pushCommit(branch, { message: "Theirs", files: { "t.txt": "t" } });
  release.resolve(null);
  const { id: work } = await executionOf(id);
  await until("the second merge", () => (worker.runsOf("publishing", work).length === 3 ? true : null));
  // It has failed too, and the next one waits.
  await Bun.sleep(400);
  await worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(id);
  expect(last.result?.reason).toBe("failed");
  expect(worker.runsOf("publishing", work)).toHaveLength(5);
  expect(pushes()).toBe(1);
});

test("a push that is under way when the connection is lost does not reach the branch", async () => {
  const { run, remote, startWorker, create, executionOf, settled } = await startWorld(defer);
  const [waiting, go] = [join(run.dir, "waiting"), join(run.dir, "go")];
  await remote.installHook("pre-receive", `touch '${waiting}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done`);
  const { proxy } = await startWorker();
  const job = await create();
  await until("the push", () => (existsSync(waiting) ? true : null));
  const branch = branchIn(await executionOf(job));
  await proxy.goOffline();
  await Bun.sleep(200);
  writeFileSync(go, "");
  await Bun.sleep(500);
  expect(await remote.tip(branch)).toBeNull();
  await proxy.goOnline();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(await remote.tip(branch)).toBe(last.commit);
});

test("a push that is under way when the lease runs out does not reach the branch", async () => {
  const { run, remote, forge, startWorker, joinByHand, create, executionOf, settled } = await startWorld(defer);
  const [waiting, go] = [join(run.dir, "waiting"), join(run.dir, "go")];
  await remote.installHook("pre-receive", `touch '${waiting}'\nwhile [ ! -e '${go}' ]; do sleep 0.02; done`);
  // The socket stays open: no call takes long enough to be given up.
  const worker = await startWorker({ httpTimeoutMs: 20_000 });
  const { proxy } = worker;
  const renewal = Promise.withResolvers<null>();
  const job = await create();
  await until("the push", () => (existsSync(waiting) ? true : null));
  proxy.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  const { id, workspace } = await executionOf(job);
  if (!workspace) throw new Error("expected a workspace");
  const other = await joinByHand();
  const grant = await until("the takeover", async () => (await other.claim())[0] ?? null);
  expect(grant.publishing?.work_execution_id).toBe(id);
  writeFileSync(go, "");
  await Bun.sleep(500);
  expect(await remote.tip(workspace.branch)).toBeNull();
  expect(proxy.calls.every(({ connection }) => connection === 1)).toBe(true);
  renewal.resolve(null);
  await expectCleaned(run, worker, id);
  expect(await remote.tip(workspace.branch)).toBeNull();
  expect(forge.calls).toEqual([]);
  await other.renew(grant);
  await other.finish(grant, { reason: "failed", summary: "", usage: { input_tokens: 0, output_tokens: 0 } });
  await settled(job);
});

test("a publishing agent that is wrong while the worker is disconnected uses up a retry", async () => {
  const { startWorker, create, executionOf, settled } = await startWorld(defer, { leaseTtlSeconds: 5 });
  const wrong = { steps: [session("p")], end: done() };
  const slow: AgentRun = { steps: [session("p"), { kind: "write_session", for_ms: 1000 }], end: done() };
  const worker = await startWorker({ script: [jobRuns(WORK), publisherRuns(slow, wrong, wrong, wrong, PUBLISH)] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("the publishing agent", () => (worker.runsOf("publishing", id).length > 0 ? true : null));
  await worker.proxy.goOffline();
  await Bun.sleep(1800);
  expect(worker.runsOf("publishing", id)).toHaveLength(1);
  await worker.proxy.goOnline();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("work.txt") });
  expect(worker.runsOf("publishing", id)).toHaveLength(4);
});

test("a publication whose retries are used up stays failed over a restart", async () => {
  const { startWorker, create, executionOf, settled } = await startWorld(defer);
  const wrong = { steps: [session("p")], end: done() };
  const worker = await startWorker({ retryDelayMs: 200, script: [jobRuns(WORK), publisherRuns(wrong, wrong, wrong, wrong, PUBLISH)] });
  // The worker ends while it waits to store the transcript again, before it has a result.
  worker.proxy.failTransfers("PUT", 503, 503);
  const job = await create();
  await worker.proxy.waitForTransfer("PUT", { timeoutMs: 15_000 });
  await worker.daemon.kill();
  const { id } = await executionOf(job);
  expect(worker.runsOf("publishing", id)).toHaveLength(4);
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("work.txt") });
  expect(worker.runsOf("publishing", id)).toHaveLength(4);
});

test("the retries of a publication are counted over a restart", async () => {
  const { forge, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ retryDelayMs: 300 });
  for (let time = 0; time < 4; time += 1) forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const job = await create();
  await until("the second failure", () => (forge.calls.length === 2 ? true : null));
  await Bun.sleep(100);
  await worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("failed");
  expect(forge.calls.map(({ method }) => method)).toEqual(Array.from({ length: 4 }, () => "forge_create_pr"));
});

test("a pull request that was found is not updated while the worker is disconnected", async () => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  const { proxy } = await startWorker({ httpTimeoutMs: 5000 });
  const [publishing, found] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  proxy.failNext("job_publishing", { kind: "hold_response", until: publishing.promise });
  const job = await create();
  await proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const { branch } = only(proxy.callsOf("job_started")).params.workspace;
  const url = forge.seed({ repo: remote.url, branch, base: MAIN, commit: base, draft: true, body: "Old" });
  forge.holdNext("forge_find_pr", found.promise);
  publishing.resolve(null);
  await until("the search", () => (forge.calls.some(({ method }) => method === "forge_find_pr") ? true : null));
  await proxy.goOffline();
  found.resolve(null);
  await Bun.sleep(500);
  expect(forge.calls.map(({ method }) => method)).not.toContain("forge_update_pr");
  expect(await forge.pullRequest(url)).toMatchObject({ draft: true, body: "Old" });
  await proxy.goOnline();
  expect((await settled(job)).last).toMatchObject({ pr: url, result: { reason: "completed" } });
  expect(await forge.pullRequest(url)).toMatchObject({ draft: false, body: MESSAGE });
});

test("a pull request that is open already is reused", async () => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker();
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create();
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const { branch } = only(worker.proxy.callsOf("job_started")).params.workspace;
  const url = forge.seed({ repo: remote.url, branch, base: MAIN, commit: base, draft: true, body: "Old" });
  release.resolve(null);
  const { last } = await settled(id);
  expect(last).toMatchObject({ pr: url, result: { reason: "completed" } });
  expect(await forge.pullRequest(url)).toMatchObject({ draft: false, body: MESSAGE, commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_find_pr", "forge_update_pr"]);
});

test.each([
  ["is closed", { open: false }, "closed"],
  ["is from a fork", { is_from_fork: true }, "fork"],
  ["has another branch", { branch: branchName("other") }, "its branch is other"],
  ["has another base", { base: branchName("other") }, "its base is other"],
])("a pull request that is found and %s is not changed", async (_name, changes, reason) => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  const { proxy } = await startWorker();
  const release = Promise.withResolvers<null>();
  proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create();
  await proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  const { branch } = only(proxy.callsOf("job_started")).params.workspace;
  const url = forge.seed({ repo: remote.url, branch, base: MAIN, commit: base, draft: true, body: "Old" });
  for (let time = 0; time < 4; time += 1) forge.alterNext("forge_find_pr", changes);
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining(reason) });
  expect(forge.calls.map(({ method }) => method)).not.toContain("forge_update_pr");
  expect(await forge.pullRequest(url)).toMatchObject({ draft: true, body: "Old" });
});

test("a target pull request from a fork is refused, and no agent starts", async () => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker();
  const target_pr = forge.seed({ repo: remote.url, branch: branchName("theirs"), base: MAIN, commit: base, is_from_fork: true });
  const { last } = await settled(await create({ target_pr }));
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("fork") });
  expect(worker.runsOf("job", last.id)).toEqual([]);
});

test("what the forge returns is checked, and a pull request that is not as intended is tried again", async () => {
  const { base, forge, startWorker, create, settled } = await startWorld(defer);
  await startWorker();
  // Each of them is another reason to go on.
  forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  forge.alterNext("forge_create_pr", { commit: base });
  forge.alterNext("forge_find_pr", { body: "Old" });
  forge.alterNext("forge_update_pr", { draft: true });
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  const methods = forge.calls.map(({ method }) => method);
  expect(methods.filter((method) => method === "forge_create_pr")).toHaveLength(4);
  expect(methods.at(-1)).toBe("forge_find_pr");
});

test.each([
  ["closed", { open: false }, "closed"],
  ["on another base", { base: branchName("other") }, "its base is other"],
  ["on another branch", { branch: branchName("other") }, "its branch is other"],
])("a pull request that stays %s fails the job after three retries", async (_name, changes, reason) => {
  const { forge, startWorker, create, settled } = await startWorld(defer);
  await startWorker();
  for (let time = 0; time < 4; time += 1) {
    for (const method of ["forge_create_pr", "forge_find_pr", "forge_update_pr"] as const) forge.alterNext(method, changes);
  }
  const { job, last } = await settled(await create());
  expect(job.status).toBe("failed");
  expect(last).toMatchObject({ commit: null, pr: null, result: { summary: expect.stringContaining(reason) } });
  expect(forge.calls.filter(({ method }) => method === "forge_create_pr")).toHaveLength(4);
});

test.each([
  ["once is updated again", 1, 2, "completed"],
  ["every time fails the job", 4, 4, "failed"],
] as const)("a target for which the forge returns another pull request %s", async (_name, times, updates, reason) => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const { proxy } = await startWorker();
  const other = pullRequestUrl("https://forge.test/pulls/other");
  for (let time = 0; time < times; time += 1) forge.alterNext("forge_update_pr", { url: other });
  const { last } = await settled(await create({ target_pr }));
  expect(last.result?.reason).toBe(reason);
  if (reason === "failed") expect(last.result?.summary).toContain(other);
  else expect(last.pr).toBe(target_pr);
  expect(forge.calls.filter(({ method }) => method === "forge_update_pr")).toHaveLength(updates);
  expect(proxy.callsOf("job_finished").map(({ refusal }) => refusal)).toEqual([null]);
});

test("a target that is closed while the agent works fails the job, and one that is closed before starts no agent", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld(defer);
  const branch = branchName("feature");
  const commit = await remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker();
  const release = Promise.withResolvers<null>();
  worker.proxy.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await worker.proxy.waitForCall("job_publishing", { timeoutMs: 15_000 });
  forge.close(target_pr);
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("closed") });
  expect(forge.calls.filter(({ method }) => method === "forge_update_pr")).toHaveLength(4);

  const next = await settled(await create({ target_pr }));
  expect(next.last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("closed"), agent: "claude" });
  expect(worker.runsOf("job", next.last.id)).toEqual([]);
});

test("the pull request goes into the target branch, or into the default branch when the base is no branch", async () => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld(defer);
  await remote.pushCommit(branchName("release"), { message: "Release", files: { "r.txt": "r" } });
  await startWorker();
  const baseOf = async (id: JobId) => {
    const { last } = await settled(id);
    if (!last.pr) throw new Error(`expected a pull request: ${last.result?.summary}`);
    return { base: (await forge.pullRequest(last.pr)).base, sha: last.workspace?.baseSha };
  };
  expect(await baseOf(await create({ base_ref: gitRef("main"), target_branch: branchName("release") }))).toEqual({
    base: branchName("release"),
    sha: base,
  });
  expect(await baseOf(await create({ base_ref: gitRef(base) }))).toEqual({ base: MAIN, sha: base });
});

test.each(["main~1", "nowhere", "HEAD", "--all", "main@{0}"])("the base %s is refused, and no agent starts", async (name) => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker();
  const { last } = await settled(await create({ base_ref: gitRef(name) }));
  expect(last.result).toMatchObject({ reason: "failed", agent: "claude", summary: expect.stringContaining(name) });
  expect(worker.runsOf("job", last.id)).toEqual([]);
  expect(worker.proxy.transfers).toEqual([]);
});

test("the agent is one that both the worker and the job accept", async () => {
  const { startWorker, create, settled } = await startWorld(defer);
  const worker = await startWorker({ tags: { ...TAGS, agents: ["claude", "pi"] }, script: SCRIPT });
  const { last } = await settled(await create(undefined, { required_tags: { agents: ["pi"] } }));
  expect(last.result).toMatchObject({ reason: "completed", agent: "pi" });
  expect(only(worker.runsOf("job", last.id)).agent).toBe("pi");
  expect(only(worker.runsOf("publishing", last.id)).agent).toBe("pi");
});
