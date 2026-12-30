import { expect, test } from "bun:test";
import { branchName, gitRef, pullRequestUrl, repositoryUrl } from "@nirvana/wire";
import type { JobId } from "@nirvana/wire";
import { readBundle } from "../src/commits.ts";
import { only, TAGS } from "../src/plane.ts";
import {
  ASKED,
  MAIN,
  MESSAGE,
  PUBLISH,
  SCRIPT,
  WORK,
  asks,
  commits,
  done,
  fails,
  jobRuns,
  publisherRuns,
  session,
  writes,
  type AgentRun,
  type AgentStep,
} from "../src/script.ts";
import { branchIn, checkpointOf, eventsOf, methodsOf, useWorlds, gate } from "../src/world.ts";

const startWorld = useWorlds();
const NOTHING: AgentRun = { steps: [session()], end: done("Nothing to do") };
const again = (...steps: readonly AgentStep[]): AgentRun => ({ steps: [session("publisher-2"), ...steps], end: done() });

test("work is committed, stored, pushed and opened as a pull request", async () => {
  const { remote, base, forge, startWorker, create, settled, expectGone } = await startWorld();
  const binary = "\u0000\u0001\r\n";
  const steps: AgentStep[] = [
    ...WORK.steps,
    writes("data.bin", binary),
    writes("debug.log", "ignored"),
    { kind: "delete_file", path: "old.txt" },
  ];
  const worker = await startWorker({ script: [jobRuns({ steps, end: done() }), publisherRuns(PUBLISH)] });
  const { job, last } = await settled(await create());
  const { branch } = last.workspace ?? {};
  if (!branch) throw new Error("expected a workspace");

  expect(job.status).toBe("completed");
  const commit = only(remote.history(branch).filter(({ id }) => id !== base));
  expect(commit).toMatchObject({ parents: [base], executions: [last.id], message: `${MESSAGE}\n\nNirvana-Execution: ${last.id}\n` });
  expect([remote.readFile(branch, "old.txt"), remote.readFile(branch, "debug.log")]).toEqual([null, null]);
  expect(remote.readFile(branch, "work.txt")).toBe("work\n");
  expect(remote.readFile(branch, "data.bin")).toBe(binary);

  if (!last.pr) throw new Error("expected a pull request");
  expect(forge.pullRequest(last.pr)).toMatchObject({ branch, base: MAIN, draft: false, body: MESSAGE, commit: commit.id });
  // The answer of the forge is enough: it is not asked again.
  expect(forge.calls).toMatchObject([{ method: "forge_create_pr", params: { title: "Title" } }]);
  expect(last).toMatchObject({ commit: commit.id, workspace: { baseSha: base, baseRef: "main" } });
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE, agent: "claude", agent_session_id: "session-1" });

  const stored = await checkpointOf(worker, last.id);
  expect(stored).toMatchObject({ base, result: { agent: "claude", agent_session_id: "session-1", end: { kind: "completed" } } });
  expect([...stored.transcript.keys()]).toEqual(["session-1.jsonl"]);
  if (stored.bundle.kind !== "present") throw new Error("expected a bundle");
  expect(remote.verifyBundle({ bundle: stored.bundle.bytes, base, branch, tip: commit.id })).toEqual([commit.id]);
  const reports = methodsOf(worker).filter((method) => method.startsWith("job_"));
  expect(reports).toEqual(["job_started", "job_publishing", "job_finished"]);
  expect(worker.machine.publishingRunsOf(last.id)).toStrictEqual([
    { role: "publishing", execution: last.id, workExecution: last.id, agent: "claude", branch, prompt: expect.stringContaining(last.id) },
  ]);
  await expectGone(last.id);
});

test("without changes nothing is committed, and there is no pull request", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns(NOTHING)] });
  const { last } = await settled(await create());
  expect(last).toMatchObject({ commit: null, pr: null, result: { reason: "completed", summary: "Nothing to do" } });
  expect((await checkpointOf(worker, last.id)).bundle).toEqual({ kind: "empty" });
  expect(remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
});

test("a target pull request is worked on and updated, and keeps its base", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld();
  const branch = branchName("feature/x");
  const tip = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const canonical = pullRequestUrl("https://forge.test/Install/org/repo/pulls/7");
  const target_pr = pullRequestUrl("https://FORGE.test:443/Install/Org/Repo/pulls/7/?tab=files#review");
  forge.seed({ repo: remote.url, url: canonical, branch, base: branchName("release"), commit: tip, draft: true });
  const worker = await startWorker();
  const { job, last } = await settled(await create({ target_pr }));
  expect(job.target_pr).toBe(target_pr);
  expect(last).toMatchObject({
    branch,
    pr: target_pr,
    workspace: { branch, baseSha: tip },
    result: { reason: "completed", pr: target_pr },
  });
  expect(only(worker.network.callsOf("job_finished")).params.result.pr).toBe(target_pr);
  expect(remote.history(branch)[0]?.parents).toEqual([tip]);
  expect(forge.pullRequest(canonical)).toMatchObject({ draft: false, body: MESSAGE, base: "release", commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_read_pr", "forge_update_pr"]);
});

test("a target pull request in another repository is refused before preparing or pushing its branch", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const repo = repositoryUrl("https://example.test/other.git");
  const target_pr = forge.seed({ repo, branch, base: MAIN, commit, draft: true, body: "Original" });
  const worker = await startWorker();
  const { last } = await settled(await create({ target_pr }));

  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("job repository") });
  expect(worker.machine.countOf("environment.prepare")).toBe(0);
  expect(remote.tip(branch)).toBe(commit);
  expect(forge.pullRequest(target_pr)).toMatchObject({ body: "Original", draft: true });
});

test("a target pull request gets the final message also without changes", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit, draft: true });
  await startWorker({ script: [jobRuns(NOTHING)] });
  const { last } = await settled(await create({ target_pr }));
  expect(last).toMatchObject({ commit: null, pr: target_pr });
  expect(forge.pullRequest(target_pr)).toMatchObject({ draft: false, body: "Nothing to do", commit });
});

test("a question publishes the work so far as a draft", async () => {
  const { admin, remote, base, forge, startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns({ ...WORK, end: asks }), publisherRuns(PUBLISH)] });
  const { job, last } = await settled(await create());
  expect(job.status).toBe("input_required");
  expect(last.result).toMatchObject({
    summary: ASKED,
    question: { id: "question-1", text: ASKED, commit: last.commit, execution_id: last.id },
  });
  if (!last.pr || !last.branch) throw new Error("expected a pull request");
  expect(forge.pullRequest(last.pr)).toMatchObject({ draft: true, body: MESSAGE });
  expect(remote.history(last.branch)[0]?.parents).toEqual([base]);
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
  [
    "leaves out the trailer of a longer message",
    { steps: [session("p"), { kind: "commit", message: MESSAGE, trailer: false }], end: done() },
  ],
  ["commits elsewhere than on the branch", { steps: [session("p"), { kind: "commit", message: "Wrong", is_detached: true }], end: done() }],
  ["starts the branch anew", { steps: [session("p"), { kind: "commit", message: "Wrong", is_orphan: true }], end: done() }],
  ["commits nothing", { steps: [session("p")], end: done() }],
  ["ends with an error", { steps: [session("p")], end: fails("No credit") }],
  ["asks a question", { steps: [session("p")], end: asks }],
];

test.each(violations)("a publishing agent that %s is run again on the work as it was", async (_name, wrong) => {
  const { remote, base, startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns(WORK), publisherRuns(wrong, again(commits()))] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE });
  if (!last.branch) throw new Error("expected a branch");
  const commit = only(remote.history(last.branch).filter(({ id }) => id !== base));
  expect(commit.parents).toEqual([base]);
  expect(remote.readFile(last.branch, "work.txt")).toBe("work\n");
  expect(remote.readFile(last.branch, "a.txt")).toBe("base\n");
  expect(remote.readFile(last.branch, "left.txt")).toBeNull();
  expect(worker.machine.publishingRunsOf(last.id).map(({ session: resumed }) => resumed)).toEqual([undefined, undefined]);
});

test("a publishing agent that restores a file which the job agent deleted is run again", async () => {
  const { remote, base, startWorker, create, settled } = await startWorld();
  const job = { steps: [...WORK.steps, { kind: "delete_file", path: "old.txt" } as const], end: done() };
  const restores = { steps: [session("p"), writes("old.txt", "old\n"), commits("Restored")], end: done() };
  const worker = await startWorker({ script: [jobRuns(job), publisherRuns(restores, again(commits()))] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "completed", summary: MESSAGE });
  const commit = only(remote.history(branchIn(last)).filter(({ id }) => id !== base));
  expect(remote.readFile(commit.id, "old.txt")).toBeNull();
  expect(remote.readFile(commit.id, "work.txt")).toBe("work\n");
  expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(2);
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
    const { admin, remote, base, forge, startWorker, create, settled } = await startWorld();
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
    expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(4);
    expect(remote.branches()).toEqual([MAIN]);
    expect(forge.calls).toEqual([]);
    const stored = await checkpointOf(worker, last.id);
    expect(stored).toMatchObject({ base, bundle: { kind: "absent" }, result: null });
    expect([...stored.transcript.keys()]).toEqual(["session-1.jsonl"]);
    expect(eventsOf(stored)).toEqual(["status", lastEvent]);
  },
);

test("work that cannot be published fails the job for that reason, also when the transcript cannot be stored", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ script: [jobRuns(WORK), WRONG] });
  worker.machine.failTransfers("PUT", 503, 503, 503);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("left.txt") });
  expect(worker.machine.transfers.map(({ status }) => status)).toEqual([503, 503, 503]);
});

test.each([
  ["the push", asks, "question"],
  ["the push", done(), "completed"],
  ["the pull request", done(), "completed"],
] as const)("a failure of %s leaves the checkpoint of the work as it was uploaded (%#)", async (failing, end, kind) => {
  const { remote, forge, startWorker, create, settled, callOf } = await startWorld();
  if (failing === "the push") remote.isRefusing = true;
  else for (let time = 0; time < 4; time += 1) forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const worker = await startWorker({ script: [jobRuns({ ...WORK, end }), publisherRuns(PUBLISH)] });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create();
  const { params } = await callOf(worker, "job_publishing");
  const uploaded = Bun.hash(worker.machine.uploaded(params.execution_id));
  release.resolve(null);
  const { job, last } = await settled(id);
  expect(job.status).toBe("failed");
  expect(last.result).not.toHaveProperty("question");
  expect(worker.machine.transfers).toMatchObject([{ operation: "PUT", status: 200 }]);
  expect(Bun.hash(worker.machine.uploaded(last.id))).toBe(uploaded);
  expect(await checkpointOf(worker, last.id)).toMatchObject({ bundle: { kind: "present" }, result: { end: { kind } } });
});

test("an expired upload URL is replaced once, and other failures are retried", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker();
  worker.machine.failTransfers("PUT", 403, 503, "abort");
  const { last } = await settled(await create());
  expect(last.result?.reason).toBe("completed");
  const { transfers } = worker.machine;
  expect(transfers.map(({ status }) => status)).toEqual([403, 503, "abort", 200]);
  const [refused, ...later] = transfers.map(({ url }) => url);
  expect(later).not.toContain(refused);
  expect(worker.network.callsOf("job_publishing")).toHaveLength(1);
});

test("a transcript whose upload was cut short by a lost connection is stored after the next renewal", async () => {
  const { startWorker, create, settled, callOf, until } = await startWorld();
  const worker = await startWorker({ retryDelayMs: 300, script: [jobRuns({ steps: [session()], end: fails("Out of credit") })] });
  const interrupted = gate();
  worker.machine.failNext("transfer.upload", { until: interrupted.promise });
  worker.machine.failTransfers("PUT", 503, 503);
  const job = await create();
  await until("in-flight upload", () => (worker.machine.countOf("transfer.upload") === 1 ? true : null));
  expect(worker.machine.transfers).toEqual([]);
  worker.network.goOffline();
  const renewal = gate();
  worker.network.failNext("lease_renew", { kind: "hold_response", until: renewal.promise });
  const renewals = worker.network.callsOf("lease_renew").length;
  worker.network.goOnline();
  await callOf(worker, "lease_renew", renewals + 1);
  interrupted.resolve(null);
  expect(worker.machine.transfers).toEqual([]);
  renewal.resolve(null);
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: "Out of credit" });
  expect(worker.machine.countOf("transfer.upload")).toBe(4);
  expect(worker.machine.transfers.filter((t) => t.operation === "PUT").map((t) => t.status)).toEqual([503, 503, 200]);
});

test("a summary of 5 MiB is reported, and a question of that size is not", async () => {
  const text = "x".repeat(5 * 1024 ** 2);
  const question: AgentRun["end"] = {
    kind: "emit",
    event: { type: "question", question_id: "q", questions: [{ text }] },
  };
  const { startWorker, create, settled } = await startWorld();
  const long = await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns({ steps: [session()], end: done(text) })] });
  const { last } = await settled(await create());
  expect([last.result?.reason, last.result?.summary.length]).toEqual(["completed", text.length]);
  await long.daemon.stop();

  const worker = await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns({ steps: [session()], end: question })] });
  const asked = await settled(await create());
  expect(asked.last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(worker.network.callsOf("job_publishing")).toEqual([]);
});

test("a final message that cannot be reported is refused before anything is published", async () => {
  const { remote, forge, startWorker, create, settled } = await startWorld();
  const long = again(commits("x".repeat(9 * 1024 ** 2)));
  const worker = await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns(WORK), publisherRuns(long, long, long, long)] });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(worker.network.callsOf("job_publishing")).toEqual([]);
  expect(remote.branches()).toEqual([MAIN]);
  expect(forge.calls).toEqual([]);
});

test("a final message that just fits into the result is published", async () => {
  const { forge, startWorker, create, settled } = await startWorld();
  // What is around it takes about 500 bytes.
  const message = "x".repeat(8 * 1024 ** 2 - 1200);
  await startWorker({ httpTimeoutMs: 10_000, script: [jobRuns(WORK), publisherRuns(again(commits(message)))] });
  const { last } = await settled(await create());
  expect([last.result?.reason, last.result?.summary.length]).toEqual(["completed", message.length]);
  expect(forge.calls).toHaveLength(1);
});

test("a pull request whose address does not fit into the result fails the job", async () => {
  const { forge, startWorker, create, settled } = await startWorld();
  forge.alterNext("forge_create_pr", { url: pullRequestUrl(`https://forge.test/${"x".repeat(9 * 1024 ** 2)}`) });
  const worker = await startWorker({ httpTimeoutMs: 10_000 });
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("too large") });
  expect(worker.network.callsOf("job_finished").map(({ refusal }) => refusal)).toEqual([null]);
});

test("an upload that fails for good fails the job, on the same connection", async () => {
  const { remote, startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ retryDelayMs: 5 });
  // Three retries of three attempts each, and then the transcript.
  worker.machine.failTransfers("PUT", ...Array.from({ length: 15 }, () => 503 as const));
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("HTTP 503") });
  expect(worker.machine.transfers).toHaveLength(15);
  expect(worker.network.calls.every(({ connection }) => connection === 1)).toBe(true);
  expect(worker.network.callsOf("job_publishing")).toEqual([]);
  expect(remote.branches()).toEqual([MAIN]);
});

test("an upload whose new URL is refused too is given up", async () => {
  const { remote, startWorker, create, settled } = await startWorld();
  const worker = await startWorker();
  worker.machine.failTransfers("PUT", 403, 403, 403, 403);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("HTTP 403") });
  // Twice for the work, and twice for the transcript that is kept instead.
  expect(worker.machine.transfers.map(({ status }) => status)).toEqual([403, 403, 403, 403]);
  expect(remote.branches()).toEqual([MAIN]);
});

test("an upload that is refused is not repeated", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker();
  worker.machine.failTransfers("PUT", 400);
  const { last } = await settled(await create());
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("HTTP 400") });
  // The second one keeps the transcript.
  expect(worker.machine.transfers.map(({ status }) => status)).toEqual([400, 200]);
  expect((await checkpointOf(worker, last.id)).bundle).toEqual({ kind: "absent" });
});

test("a push whose reply was lost is not merged again when another commit follows it", async () => {
  const { remote, forge, startWorker, create, executionOf, settled, until } = await startWorld();
  const worker = await startWorker();
  const reply = gate();
  worker.machine.failNext("repository.push", { until: reply.promise });
  const job = await create();
  await until("the push", () => (worker.machine.countOf("repository.push") === 1 ? true : null));
  const { id } = await executionOf(job);
  const { bundle } = await checkpointOf(worker, id);
  if (bundle.kind !== "present") throw new Error("expected a bundle");
  const { branch, tip, commits: sent } = readBundle(bundle.bytes);
  expect(remote.receive(branch, tip, sent)).toBe("pushed");
  const head = remote.pushCommit(branch, { message: "Operator", files: { "extra.txt": "extra" } });
  reply.resolve(null);
  const { last } = await settled(job);
  expect(last).toMatchObject({ commit: tip, result: { reason: "completed", summary: MESSAGE } });
  expect(remote.tip(branch)).toBe(head);
  expect(worker.machine.publishingRunsOf(id)).toHaveLength(1);
  expect(worker.machine.countOf("repository.push")).toBe(1);
  if (!last.pr) throw new Error("expected a pull request");
  expect(forge.pullRequest(last.pr)).toMatchObject({ commit: head, body: MESSAGE });
});

test("a competing push is merged, without a second checkpoint", async () => {
  const { remote, forge, startWorker, create, settled, callOf } = await startWorld();
  const branch = branchName("feature");
  const before = remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n", "gone.txt": "g" } });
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
    script: [jobRuns(job), publisherRuns(PUBLISH, again(merge(false)), again(merge(true)))],
  });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  // They delete a file too, which is no deletion of the publishing agent.
  const competing = remote.pushCommit(branch, {
    message: "Theirs",
    files: { "a.txt": "theirs\n", "t.txt": "t" },
    deletes: ["gone.txt"],
  });
  release.resolve(null);

  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "completed", summary: merged });
  const [tip, ...others] = remote.history(branch);
  expect(tip).toMatchObject({ id: last.commit, executions: [last.id] });
  expect(tip?.parents).toHaveLength(2);
  expect(tip?.parents).toContain(competing);
  expect(others.filter(({ executions }) => executions.includes(last.id))).toHaveLength(1);
  expect(remote.readFile(branch, "a.txt")).toBe("both\n");
  expect(remote.readFile(branch, "gone.txt")).toBeNull();
  expect(forge.pullRequest(target_pr)).toMatchObject({ body: merged, commit: last.commit });
  expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(3);
  expect(worker.machine.publishingRunsOf(last.id)[1]?.prompt).toContain(competing);
  expect(worker.machine.transfers).toHaveLength(1);
  expect(worker.network.callsOf("job_publishing")).toHaveLength(1);
});

test("a merge that loses a file of the other side is not pushed", async () => {
  const { remote, forge, startWorker, create, settled, callOf } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const theirs = gitRef("refs/remotes/origin/feature");
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: MESSAGE, resolutions: { "a.txt": "both\n" } } };
  const loses = again(merge, { kind: "delete_file", path: "t.txt" }, commits("Lost"));
  const job = { steps: [session(), writes("a.txt", "ours\n")], end: done() };
  const worker = await startWorker({ script: [jobRuns(job), publisherRuns(PUBLISH, loses, loses, loses, loses)] });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  const competing = remote.pushCommit(branch, { message: "Theirs", files: { "a.txt": "theirs\n", "t.txt": "t" } });
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("t.txt") });
  expect(remote.tip(branch)).toBe(competing);
});

/** Has work that deletes `old.txt` meet this change of someone else, and these merges. */
async function mergeAfterDeletion(files: Record<string, string>, ...merges: readonly AgentRun[]) {
  const world = await startWorld();
  const { remote, forge, startWorker, create, settled, callOf } = world;
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const work = { ...WORK, steps: [...WORK.steps, { kind: "delete_file", path: "old.txt" } as const] };
  const worker = await startWorker({ script: [jobRuns(work), publisherRuns(PUBLISH, ...merges)] });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  remote.pushCommit(branch, { message: "Theirs", files });
  release.resolve(null);
  const { last } = await settled(id);
  return { last, runs: worker.machine.publishingRunsOf(last.id).length, old: remote.readFile(branch, "old.txt") };
}
const mergeOf = (resolutions: Record<string, string>): AgentStep => ({
  kind: "merge",
  theirs: gitRef("refs/remotes/origin/feature"),
  commit: { message: "Merged", resolutions },
});

test("a push that is refused after all its retries were used gives the publication up", async () => {
  const { remote, forge, startWorker, create, settled, callOf } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker();
  for (let time = 0; time < 3; time += 1) worker.machine.failNext("repository.push", { error: new Error("no route") });
  const release = gate();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  const competing = remote.pushCommit(branch, { message: "Theirs", files: { "t.txt": "t" } });
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("someone else has pushed") });
  expect(worker.machine.countOf("repository.push")).toBe(4);
  expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(1);
  expect(remote.tip(branch)).toBe(competing);
});

test("a merge that is committed with its conflicts is made again", async () => {
  const conflicted: AgentStep = {
    kind: "merge",
    theirs: gitRef("refs/remotes/origin/feature"),
    commit: { message: "Conflicted", resolutions: { "old.txt": "<<<<<<<" }, has_conflicts: true },
  };
  const { last, runs, old } = await mergeAfterDeletion(
    { "old.txt": "theirs\n" },
    again(conflicted),
    again(mergeOf({ "old.txt": "theirs\n" })),
  );
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect([runs, old]).toEqual([3, "theirs\n"]);
});

test("a merge that restores a file which the job agent deleted is made again", async () => {
  const restores = again(mergeOf({}), writes("old.txt", "old\n"), commits("Restored"));
  const { last, runs, old } = await mergeAfterDeletion({ "t.txt": "t" }, restores, again(mergeOf({})));
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect([runs, old]).toEqual([3, null]);
});

test("a merge may keep a deleted file that someone else has changed", async () => {
  const { last, runs, old } = await mergeAfterDeletion({ "old.txt": "theirs\n" }, again(mergeOf({ "old.txt": "theirs\n" })));
  expect(last.result).toMatchObject({ reason: "completed", summary: "Merged" });
  expect([runs, old]).toEqual([2, "theirs\n"]);
});

test("a merge that succeeds starts the count of retries again", async () => {
  const { remote, forge, startWorker, create, settled, until, callOf } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const merge = (message: string): AgentRun =>
    again({ kind: "merge", theirs: gitRef("refs/remotes/origin/feature"), commit: { message, resolutions: {} } });
  const publisher = publisherRuns(PUBLISH, again(), again(), merge("First"), again(), again(), merge("Second"));
  const worker = await startWorker({ retryDelayMs: 5, script: [jobRuns(WORK), publisher] });
  // The second push, which is the first that the remote would accept, waits until someone else has pushed.
  const go = gate();
  worker.machine.failNext("repository.push", {});
  worker.machine.failNext("repository.push", { until: go.promise });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  const one = remote.pushCommit(branch, { message: "One", files: { "one.txt": "1" } });
  release.resolve(null);
  await until("the second push", () => (worker.machine.countOf("repository.push") === 2 ? true : null));
  const two = remote.pushCommit(branch, { message: "Two", files: { "two.txt": "2" } });
  go.resolve(null);

  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "completed", summary: "Second" });
  expect(worker.machine.publishingRunsOf(last.id)).toHaveLength(7);
  // One before each merge, and none after a merge that failed.
  expect(worker.machine.countOf("repository.push")).toBe(3);
  expect(remote.history(branch).map((entry) => entry.id)).toEqual(expect.arrayContaining([one, two]));
});

test("a merge that was failing goes on after a restart, without another push before it", async () => {
  const { remote, forge, startWorker, create, settled, executionOf, until, callOf } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "a.txt": "start\n" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const wrong = again();
  const script = [jobRuns(WORK), publisherRuns(PUBLISH, wrong, wrong, wrong, wrong)];
  const worker = await startWorker({ retryDelayMs: 300, script });
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  remote.pushCommit(branch, { message: "Theirs", files: { "t.txt": "t" } });
  release.resolve(null);
  const { id: work } = await executionOf(id);
  await until("the second merge", () => (worker.machine.publishingRunsOf(work).length === 3 ? true : null));
  expect(worker.machine.publishingRunsOf(work)).toHaveLength(3);
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(id);
  expect(last.result?.reason).toBe("failed");
  expect(worker.machine.publishingRunsOf(work)).toHaveLength(5);
  expect(worker.machine.countOf("repository.push")).toBe(1);
});

test("a push that is under way when the connection is lost does not reach the branch", async () => {
  const { remote, startWorker, create, executionOf, settled, until, time } = await startWorld();
  const go = gate();
  const worker = await startWorker();
  worker.machine.failNext("repository.push", { until: go.promise });
  const job = await create();
  await until("the push", () => (worker.machine.countOf("repository.push") === 1 ? true : null));
  const branch = branchIn(await executionOf(job));
  worker.network.goOffline();
  await time.settle();
  go.resolve(null);
  await time.settle();
  expect(worker.machine.countOf("repository.push")).toBe(1);
  expect(remote.tip(branch)).toBeNull();
  worker.network.goOnline();
  const { last, executions } = await settled(job);
  expect(executions).toHaveLength(1);
  expect(last.result?.reason).toBe("completed");
  expect(remote.tip(branch)).toBe(last.commit);
  expect(worker.machine.countOf("repository.push")).toBe(2);
});

test("a push that is under way when the lease runs out does not reach the branch", async () => {
  const { remote, forge, startWorker, joinByHand, create, executionOf, settled, until, time, expireLease, expectGone } = await startWorld();
  const go = gate();
  // The socket stays open: no call takes long enough to be given up.
  const worker = await startWorker({ httpTimeoutMs: 20_000 });
  worker.machine.failNext("repository.push", { until: go.promise });
  const renewal = Promise.withResolvers<null>();
  const job = await create();
  await until("the push", () => (worker.machine.countOf("repository.push") === 1 ? true : null));
  worker.network.failNext("lease_renew", { kind: "hold_call", until: renewal.promise });
  const { id, workspace } = await executionOf(job);
  if (!workspace) throw new Error("expected a workspace");
  const other = await joinByHand();
  await expireLease(job);
  const grant = await other.claimOne();
  expect(grant.publishing?.work_execution_id).toBe(id);
  go.resolve(null);
  await time.settle();
  expect(remote.tip(workspace.branch)).toBeNull();
  expect(worker.network.calls.every(({ connection }) => connection === 1)).toBe(true);
  renewal.resolve(null);
  await expectGone(id);
  expect(remote.tip(workspace.branch)).toBeNull();
  expect(worker.machine.countOf("repository.push")).toBe(1);
  expect(forge.calls).toEqual([]);
  await other.renew(grant);
  await other.finish(grant, { reason: "failed", summary: "", usage: { input_tokens: 0, output_tokens: 0 } });
  await settled(job);
});

test("a publishing agent that is wrong while the worker is disconnected uses up a retry", async () => {
  const { startWorker, create, executionOf, settled, until } = await startWorld({ leaseTtlSeconds: 5 });
  const wrong = { steps: [session("p")], end: done() };
  const finish = gate();
  const slow: AgentRun = { steps: [session("p"), { kind: "wait", until: finish.promise }], end: done() };
  const worker = await startWorker({ script: [jobRuns(WORK), publisherRuns(slow, wrong, wrong, wrong, PUBLISH)] });
  const job = await create();
  const { id } = await executionOf(job);
  await until("the publishing agent", () => (worker.machine.publishingRunsOf(id).length > 0 ? true : null));
  worker.network.goOffline();
  finish.resolve(null);
  await until("the publisher stopped", () => (worker.machine.alive().length === 0 ? true : null));
  const { attempts } = worker.network;
  await until("two more attempts to connect", () => (worker.network.attempts >= attempts + 2 ? true : null));
  expect(worker.machine.publishingRunsOf(id)).toHaveLength(1);
  worker.network.goOnline();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("work.txt") });
  expect(worker.machine.publishingRunsOf(id)).toHaveLength(4);
});

test("a publication whose retries are used up stays failed over a restart", async () => {
  const { startWorker, create, executionOf, settled, transferOf } = await startWorld();
  const wrong = { steps: [session("p")], end: done() };
  const worker = await startWorker({ retryDelayMs: 200, script: [jobRuns(WORK), publisherRuns(wrong, wrong, wrong, wrong, PUBLISH)] });
  // The worker ends while it waits to store the transcript again, before it has a result.
  worker.machine.failTransfers("PUT", 503, 503);
  const job = await create();
  await transferOf(worker, "PUT");
  worker.daemon.kill();
  const { id } = await executionOf(job);
  expect(worker.machine.publishingRunsOf(id)).toHaveLength(4);
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("work.txt") });
  expect(worker.machine.publishingRunsOf(id)).toHaveLength(4);
});

test("the retries of a publication are counted over a restart", async () => {
  const { forge, startWorker, create, settled, until } = await startWorld();
  const worker = await startWorker({ retryDelayMs: 300 });
  for (let time = 0; time < 4; time += 1) forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  const job = await create();
  await until("the second failed create", () => (forge.calls.length === 2 ? true : null));
  expect(forge.calls).toHaveLength(2);
  worker.daemon.kill();
  await worker.daemon.restart();
  const { last } = await settled(job);
  expect(last.result?.reason).toBe("failed");
  expect(forge.calls.map(({ method }) => method)).toEqual(Array.from({ length: 4 }, () => "forge_create_pr"));
});

test("a pull request that was found is not updated while the worker is disconnected", async () => {
  const { remote, base, forge, startWorker, create, settled, until, callOf } = await startWorld();
  const worker = await startWorker({ httpTimeoutMs: 5000 });
  const [publishing, found] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  worker.network.failNext("job_publishing", { kind: "hold_response", until: publishing.promise });
  const job = await create();
  await callOf(worker, "job_publishing");
  const { branch } = only(worker.network.callsOf("job_started")).params.workspace;
  const url = forge.seed({ repo: remote.url, branch, base: MAIN, commit: base, draft: true, body: "Old" });
  forge.holdNext("forge_find_pr", found.promise);
  publishing.resolve(null);
  await until("the search", () => (forge.calls.some(({ method }) => method === "forge_find_pr") ? true : null));
  worker.network.goOffline();
  found.resolve(null);
  const { attempts } = worker.network;
  await until("two more attempts to connect", () => (worker.network.attempts >= attempts + 2 ? true : null));
  expect(forge.calls.map(({ method }) => method)).not.toContain("forge_update_pr");
  expect(forge.pullRequest(url)).toMatchObject({ draft: true, body: "Old" });
  worker.network.goOnline();
  expect((await settled(job)).last).toMatchObject({ pr: url, result: { reason: "completed" } });
  expect(forge.pullRequest(url)).toMatchObject({ draft: false, body: MESSAGE });
});

test("a collision reuses the pull request with the same head and destination", async () => {
  const { remote, base, forge, startWorker, create, settled, callOf } = await startWorld();
  const worker = await startWorker();
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create();
  await callOf(worker, "job_publishing");
  const { branch } = only(worker.network.callsOf("job_started")).params.workspace;
  const other = forge.seed({ repo: remote.url, branch, base: branchName("release"), commit: base, draft: true, body: "Release" });
  const url = forge.seed({ repo: remote.url, branch, base: MAIN, commit: base, draft: true, body: "Old" });
  release.resolve(null);
  const { last } = await settled(id);
  expect(last).toMatchObject({ pr: url, result: { reason: "completed" } });
  expect(forge.pullRequest(url)).toMatchObject({ draft: false, body: MESSAGE, commit: last.commit });
  expect(forge.pullRequest(other)).toMatchObject({ draft: true, body: "Release" });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_find_pr", "forge_update_pr"]);
});

test.each([
  ["is closed", { open: false }, "closed"],
  ["is from a fork", { is_from_fork: true }, "fork"],
  ["has another branch", { branch: branchName("other") }, "its branch is other"],
  ["has another base", { base: branchName("other") }, "its base is other"],
])("a pull request that is found and %s is not changed", async (_name, changes, reason) => {
  const { remote, base, forge, startWorker, create, settled, callOf } = await startWorld();
  const worker = await startWorker();
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create();
  await callOf(worker, "job_publishing");
  const { branch } = only(worker.network.callsOf("job_started")).params.workspace;
  const url = forge.seed({ repo: remote.url, branch, base: MAIN, commit: base, draft: true, body: "Old" });
  for (let time = 0; time < 4; time += 1) forge.alterNext("forge_find_pr", changes);
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining(reason) });
  expect(forge.calls.map(({ method }) => method)).not.toContain("forge_update_pr");
  expect(forge.pullRequest(url)).toMatchObject({ draft: true, body: "Old" });
});

test("a target pull request from a fork is refused, and no agent starts", async () => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld();
  const worker = await startWorker();
  const target_pr = forge.seed({ repo: remote.url, branch: branchName("theirs"), base: MAIN, commit: base, is_from_fork: true });
  const { last } = await settled(await create({ target_pr }));
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("fork") });
  expect(worker.machine.jobRunsOf(last.id)).toEqual([]);
});

test("what the forge returns is checked, and a pull request that is not as intended is tried again", async () => {
  const { base, forge, startWorker, create, settled } = await startWorld();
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
  const { forge, startWorker, create, settled } = await startWorld();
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
  const { remote, forge, startWorker, create, settled } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, url: pullRequestUrl("https://forge.test/org/repo/pull/7"), branch, base: MAIN, commit });
  const worker = await startWorker();
  const other = pullRequestUrl("https://forge.test/Org/Repo/pull/8?tab=files");
  for (let time = 0; time < times; time += 1) forge.alterNext("forge_update_pr", { url: other });
  const { last } = await settled(await create({ target_pr }));
  expect(last.result?.reason).toBe(reason);
  if (reason === "failed") expect(last.result?.summary).toContain(other);
  else expect(last.pr).toBe(target_pr);
  expect(forge.calls.filter(({ method }) => method === "forge_update_pr")).toHaveLength(updates);
  expect(worker.network.callsOf("job_finished").map(({ refusal }) => refusal)).toEqual([null]);
});

test("a target that is closed while the agent works fails the job, and one that is closed before starts no agent", async () => {
  const { remote, forge, startWorker, create, settled, callOf } = await startWorld();
  const branch = branchName("feature");
  const commit = remote.pushCommit(branch, { message: "Before", files: { "b.txt": "b" } });
  const target_pr = forge.seed({ repo: remote.url, branch, base: MAIN, commit });
  const worker = await startWorker();
  const release = Promise.withResolvers<null>();
  worker.network.failNext("job_publishing", { kind: "hold_response", until: release.promise });
  const id = await create({ target_pr });
  await callOf(worker, "job_publishing");
  forge.close(target_pr);
  release.resolve(null);
  const { last } = await settled(id);
  expect(last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("closed") });
  expect(forge.calls.filter(({ method }) => method === "forge_update_pr")).toHaveLength(4);

  const next = await settled(await create({ target_pr }));
  expect(next.last.result).toMatchObject({ reason: "failed", summary: expect.stringContaining("closed"), agent: "claude" });
  expect(worker.machine.jobRunsOf(next.last.id)).toEqual([]);
});

test("the pull request goes into the target branch, or into the default branch when the base is no branch", async () => {
  const { remote, base, forge, startWorker, create, settled } = await startWorld();
  remote.pushCommit(branchName("release"), { message: "Release", files: { "r.txt": "r" } });
  await startWorker();
  const baseOf = async (id: JobId) => {
    const { last } = await settled(id);
    if (!last.pr) throw new Error(`expected a pull request: ${last.result?.summary}`);
    return { base: forge.pullRequest(last.pr).base, sha: last.workspace?.baseSha };
  };
  expect(await baseOf(await create({ base_ref: gitRef("main"), target_branch: branchName("release") }))).toEqual({
    base: branchName("release"),
    sha: base,
  });
  expect(await baseOf(await create({ base_ref: gitRef(base) }))).toEqual({ base: MAIN, sha: base });
  remote.tags.set("v1", base);
  remote.defaultBranch = branchName("release");
  expect(await baseOf(await create({ base_ref: gitRef("v1") }))).toEqual({ base: remote.defaultBranch, sha: base });
});

test("a missing base fails the job before an agent starts", async () => {
  const name = "nowhere";
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker();
  const { last } = await settled(await create({ base_ref: gitRef(name) }));
  expect(last.result).toMatchObject({ reason: "failed", agent: "claude", summary: expect.stringContaining(name) });
  expect(worker.machine.jobRunsOf(last.id)).toEqual([]);
  expect(worker.machine.transfers).toEqual([]);
});

test("the agent is one that both the worker and the job accept", async () => {
  const { startWorker, create, settled } = await startWorld();
  const worker = await startWorker({ tags: { ...TAGS, agents: ["claude", "pi"] }, script: SCRIPT });
  const { last } = await settled(await create(undefined, { required_tags: { agents: ["pi"] } }));
  expect(last.result).toMatchObject({ reason: "completed", agent: "pi" });
  expect(only(worker.machine.jobRunsOf(last.id)).agent).toBe("pi");
  expect(only(worker.machine.publishingRunsOf(last.id)).agent).toBe("pi");
});
