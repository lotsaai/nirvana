import { deepStrictEqual, equal, ok, rejects } from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, makeUpstream, must, until } from "./helpers.ts";
import { withControl } from "./runtime.ts";
import {
  cancellation,
  checkpointOrder,
  lateCancel,
  resumeLimit,
  reusedPid,
  staleDiscard,
  unansweredAcquisition,
} from "./worker-lifecycle.ts";
import { adminHeaders, fault, fixture, workerEntry, type Mutant } from "./worker-probe.ts";
import { archive, takeover, type Takeover } from "./worker-recovery.ts";
import { checkpointStream, daemonTimers } from "./worker-timers.ts";

async function reconnect(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("reconnect");
  try {
    const id = await f.submit("restart");
    await fault(url, w, { method: "PUT", suffix: "/agent-session", mode: "timeout", remaining: 1 });
    await fault(url, w, { method: "PUT", suffix: "/agent-session", mode: "lose", remaining: 2 });
    w.start();
    const row = must((await f.state(id, "running")).executions[0], "running execution");
    const path = `/executions/${row.id}/agent-session`;
    await until(
      async () => (await f.calls()).filter((c) => c.path === path && c.status !== undefined).length >= 4,
      "two retries and reconnect replay",
    );
    const calls = await f.calls();
    const sends = calls.filter((c) => c.path === path);
    equal(sends.length, 4);
    const first = must(sends[0], "first start report");
    const second = must(sends[1], "first retry");
    const third = must(sends[2], "second retry");
    const replay = must(sends[3], "replayed report");
    for (const send of sends) equal(send.body, first.body);
    const initialBackoff = second.at - first.at - 2000;
    const nextBackoff = third.at - must(second.answeredAt, "first retry response");
    ok(Math.abs(initialBackoff - w.config.retry.retryDelay * 1000) < 300, "REST timeout plus configured retry delay");
    ok(nextBackoff > initialBackoff, "REST retry backoff did not increase");
    const socket = calls.findLastIndex((c) => c.path === "/socket" && c.at <= replay.at);
    ok(socket >= 0 && must(calls[socket], "reopened socket").at >= third.at, "no socket reconnect after exhausted retries");
    const afterOpen = calls.slice(socket + 1, calls.indexOf(replay));
    ok(
      afterOpen.some((c) => c.path === `/leases/${row.lease.id}` && c.status === 200),
      "pending report replayed before lease reconfirmation",
    );
    ok(!afterOpen.some((c) => c.path === "/leases"), "claimed before replay");
    await w.stop();
    w.start();
    writeFileSync(join(w.home, "release-restart"), "");
    await f.state(id, "completed");
    deepStrictEqual(w.starts(), ["restart:start::"], "restarted a live agent");
  } finally {
    writeFileSync(join(w.home, "release-restart"), "");
    await w.dispose();
  }
}

async function workspace(url: string, dir: string, driver: "jj" | "worktree") {
  const f = await fixture(url, dir);
  const w = await f.worker(`driver-${driver}`, { fallback: driver === "worktree" });
  try {
    const id = await f.submit("takeover-driver");
    w.start();
    const row = must((await f.state(id, "completed")).executions[0], "finished execution");
    equal(row.workspace?.driver, driver);
    equal(row.result?.reason, "completed");
    await until(() => !existsSync(w.workspace(row.id)), "worker removed workspace");
    const tip = await f.tip();
    ok(tip);
    equal(await git(f.upstream.bare, "show", `${tip}:takeover.txt`), row.id);
  } finally {
    await w.dispose();
  }
}

async function hungTool(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("hung-tool");
  try {
    const id = await f.submit("hang");
    w.start();
    await f.state(id, "completed");
    ok(
      w.starts().some((line) => line.startsWith("hang:resume:") && line.includes("bash")),
      "missing hung-tool steering",
    );
  } finally {
    await w.dispose();
  }
}

async function questionAndConflict(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("question-conflict", { timers: true });
  const issues: string[] = [];
  async function verify(id: Parameters<typeof f.job>[0], status: "completed" | "input_required") {
    const row = must((await f.state(id, status)).executions[0], "published execution");
    const result = row.result;
    ok(result?.reason === status && result.pr);
    equal(row.lease.release_reason, "finished");
    const matching = f.prs().filter((item) => item.url === result.pr);
    equal(matching.length, 1);
    const pr = must(matching[0], "published PR");
    equal(pr.base, "main");
    equal(pr.draft, status === "input_required");
    const commit = result.reason === "input_required" ? result.question.commit : result.commit;
    equal(await git(f.upstream.bare, "rev-parse", `refs/heads/${pr.head}`), commit);
    ok(commit);
    const trailer = await git(f.upstream.bare, "show", "-s", "--format=%(trailers:key=Nirvana-Execution,valueonly)", commit);
    if (trailer !== row.id) issues.push(`${status} commit ${commit} missing execution trailer ${row.id}`);
    const calls = (await f.calls()).filter((c) => c.method === "PUT" && c.path.startsWith(`/executions/${row.id}/`));
    const names = calls.map((c) => c.path.split("/").at(-1));
    const uploaded = calls.findIndex((c) => archive(c.path));
    const pushed = names.indexOf("branch-pushed");
    const published = names.indexOf("published");
    if (!(
      names.includes("agent-session") &&
      names.lastIndexOf("agent-session") < names.indexOf("publishing") &&
      names.lastIndexOf("publishing") < uploaded &&
      uploaded >= 0 &&
      names.lastIndexOf("checkpoint") < pushed &&
      names.lastIndexOf("branch-pushed") < published &&
      names.lastIndexOf("published") < names.indexOf("result") &&
      names.at(-1) === "result"
    ))
      issues.push(`${status} wire order: ${names.join(", ")}`);
    for (const call of calls.filter((c) => c.path.endsWith("/publishing")))
      if (call.body && Object.keys(JSON.parse(call.body)).length)
        issues.push("job_publishing carries data other than the execution and lease identifiers");
    for (const call of calls.filter((c) => c.path.endsWith("/branch-pushed")))
      deepStrictEqual(JSON.parse(call.body), { branch: pr.head, commit });
    for (const call of calls.filter((c) => c.path.endsWith("/published")))
      deepStrictEqual(JSON.parse(call.body), { branch: pr.head, commit, pr: pr.url });
    const transcript = await fetch(`${url}/jobs/${id}/transcript`, { headers: adminHeaders });
    equal(transcript.status, 200);
    await transcript.body?.cancel();
    return result;
  }
  try {
    const race = await f.submit("race.txt");
    const tree = await git(f.upstream.bare, "rev-parse", "refs/heads/main^{tree}");
    const competingCommit = await git(f.upstream.bare, "commit-tree", tree, "-p", "refs/heads/main", "-m", "prior worker push");
    // Simulate the prior worker winning the race at Git, before any push acknowledgement.
    const hook = join(f.upstream.bare, "hooks", "update");
    writeFileSync(
      hook,
      `#!/bin/sh
set -eu
case "$1" in refs/heads/*) ;; *) exit 0 ;; esac
git update-ref "$1" ${competingCommit} "$2"
printf '%s' ${competingCommit} > '${join(w.home, "merge-tip")}'
rm "$0"
exit 1
`,
      { mode: 0o700 },
    );
    w.start();
    const merged = await verify(race, "completed");
    ok(merged.reason === "completed" && merged.commit);
    ok(!existsSync(hook), "push conflict was not injected");
    await git(f.upstream.bare, "merge-base", "--is-ancestor", competingCommit, merged.commit);
    const q = await f.submit("question");
    const draft = await verify(q, "input_required");
    const response = await f.admin.jobs({ id: q }).comments.post({ text: "left" });
    ok(response.data);
    const done = await verify(response.data.id, "completed");
    equal(done.pr, draft.pr);
    equal(f.prs().find((pr) => pr.url === draft.pr)?.draft, false, "question draft must be ready");
    equal(w.starts().filter((line) => line.startsWith("reply:resume:left:")).length, 1);
    const db = w.db();
    try {
      await until(() => db.query("SELECT 1 FROM reports LIMIT 1").get() === null, "answered report journal drained");
    } finally {
      db.close();
    }
    deepStrictEqual(issues, [], "publication must acknowledge archive, push and verified PR before settling");
  } finally {
    await w.dispose();
  }
}

async function weighted(url: string, dir: string, shared: boolean) {
  const f = await fixture(url, dir);
  const other = shared ? f.upstream : await makeUpstream(dir, "other");
  const w = await f.worker("weighted", { capacity: 3 });
  try {
    const heavy = await f.submit("slot-heavy", { weight: 2, priority: 90 });
    const light = await f.submit("slot-light", { weight: 1, priority: 80, repo: other.bare });
    const queued = await f.submit("slot-queued", { weight: 2 });
    w.start();
    const claim = await until(async () => (await f.calls()).find((c) => c.path === "/leases" && c.response), "initial weighted claim");
    const batch: { leases: { job: { id: string; weight: number } }[] } = JSON.parse(must(claim.response, "weighted grants"));
    deepStrictEqual(
      batch.leases.map(({ job }) => [job.id, job.weight]),
      [
        [heavy, 2],
        [light, 1],
      ],
    );
    await Promise.all([f.state(heavy, "running"), f.state(light, "running")]);
    equal((await f.job(queued)).job.status, "queued");
    writeFileSync(join(w.home, "release-slot-light"), "");
    await f.state(light, "completed");
    await until(
      async () => (await f.calls()).some((c) => c.path === "/leases" && c.method === "POST" && /"slots":\s*1\b/u.test(c.body)),
      "one released slot",
    );
    equal((await f.job(queued)).job.status, "queued", "two-slot job claimed with one slot free");
    writeFileSync(join(w.home, "release-slot-heavy"), "");
    await f.state(queued, "running");
    writeFileSync(join(w.home, "release-slot-queued"), "");
    await Promise.all([f.state(heavy, "completed"), f.state(queued, "completed")]);
    equal(w.starts().length, 3);
  } finally {
    await w.dispose();
  }
}

async function targetPullRequests(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("targets");
  try {
    const id = await f.submit("pr-advance", { target_branch: "feature/x" });
    const repo = f.upstream.bare;
    w.start();
    const completed = await f.state(id, "completed");
    const result = completed.executions[0]?.result;
    ok(result?.reason === "completed" && result.commit && result.pr);
    equal(await f.tip(), result.commit);
    equal(f.prs().find((pr) => pr.url === result.pr)?.base, "feature/x");
    equal(await git(repo, "show", `${result.commit}:pr-advance`), "pr-advance");
    const question = await f.submit("question");
    const asked = (await f.state(question, "input_required")).executions[0]?.result;
    ok(asked?.reason === "input_required" && asked.pr);
    const draft = must(
      f.prs().find((pr) => pr.url === asked.pr),
      "existing draft",
    );
    ok(draft.draft);
    const target = await f.submit("pr-existing", { target_pr: draft.url });
    const updated = (await f.state(target, "completed")).executions[0]?.result;
    ok(updated?.reason === "completed" && updated.commit);
    equal(updated.pr, draft.url);
    equal(await git(repo, "rev-parse", `refs/heads/${draft.head}`), updated.commit);
    equal(await git(repo, "show", `${updated.commit}:pr-existing`), "pr-existing");
    equal(f.prs().length, 2);
    equal(f.prs().find((pr) => pr.url === draft.url)?.draft, false, "a draft opened for a question must become ready");
  } finally {
    await w.dispose();
  }
}

type Exercise = (url: string, dir: string, mutant?: Mutant) => Promise<void>;
const mutants: { scenario: string; exercise: Exercise; mutant: Mutant; detects: RegExp }[] = [
  {
    scenario: "takeover-diff-present",
    exercise: (url, dir, mutant) => takeover(url, dir, "diff-present", mutant),
    mutant: "ignore-checkpoint",
    detects: /diff-present: replacement agent rerun decision/u,
  },
  { scenario: "resume-limit", exercise: resumeLimit, mutant: "resume-limit", detects: /sixth resume attempted/u },
  { scenario: "cancel", exercise: cancellation, mutant: "missing-sweep", detects: /detached process survived cancellation/u },
  {
    scenario: "checkpoint-order",
    exercise: checkpointOrder,
    mutant: "finish-before-checkpoint",
    detects: /finish sent before checkpoint acknowledgement/u,
  },
  { scenario: "reused-pid", exercise: reusedPid, mutant: "allow-reused-pid", detects: /reused PID's unrelated process was signalled/u },
];
const passed = new Set<string>();
const scenarios = new Map<string, Exercise>([
  ...mutants.map(({ scenario, exercise }): [string, Exercise] => [scenario, exercise]),
  ["weighted", (url, dir) => weighted(url, dir, false)],
  ["weighted-shared", (url, dir) => weighted(url, dir, true)],
  ["pr-targets", targetPullRequests],
  ["checkpoint-stream", checkpointStream],
  ["unanswered-claim", unansweredAcquisition],
  ["late-cancel", lateCancel],
  ["stale-discard", staleDiscard],
  ["reconnect", reconnect],
  ["timers", daemonTimers],
  ["hung-tool", hungTool],
  ["question-conflict", questionAndConflict],
  ["jj", (url, dir) => workspace(url, dir, "jj")],
  ["worktree", (url, dir) => workspace(url, dir, "worktree")],
]);
const recoveries: Takeover[] = ["diff-present", "diff-absent", "archive-absent", "pushed", "push-unreported", "pr-unreported"];
for (const mode of recoveries) scenarios.set(`takeover-${mode}`, (url, dir) => takeover(url, dir, mode));
for (const { scenario, exercise, mutant, detects } of mutants) {
  scenarios.set(`mutant-${mutant}`, async (url, dir) => {
    ok(passed.has(scenario), `failed baseline cannot demonstrate ${mutant}`);
    await rejects(exercise(url, dir, mutant), detects, `${mutant} should fail its own ${scenario} assertion`);
  });
}
const requested = process.argv.slice(2);
const publicationCases = new Set([
  "question-conflict",
  "pr-targets",
  "checkpoint-stream",
  ...recoveries.map((mode) => `takeover-${mode}`),
  "mutant-ignore-checkpoint",
]);
const selected =
  requested.length === 1 && requested[0] === "--publication"
    ? publicationCases
    : requested.length === 1 && requested[0] === "--lifecycle"
      ? [...scenarios.keys()].filter((name) => !publicationCases.has(name))
      : requested.length
        ? requested
        : scenarios.keys();
for (const name of selected) {
  try {
    const exercise = must(scenarios.get(name), `worker scenario ${name}`);
    await withControl((url, dir) => exercise(url, dir), workerEntry);
    passed.add(name);
    console.log(`PASS daemon ${name}`);
  } catch (error) {
    console.error(`FAIL daemon ${name}`, error);
    process.exitCode = 1;
  }
}
