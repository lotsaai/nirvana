import { Buffer } from "node:buffer";
import { deepStrictEqual, equal, ok, rejects } from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, makeUpstream, must, until } from "./helpers.ts";
import { checkLocalArchive, checkpointFiles } from "./checkpoint.ts";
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
import { command, fault, fixture, workerEntry, type Mutant } from "./worker-probe.ts";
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

async function agentSelection(url: string, dir: string, agent: "claude" | "pi") {
  const f = await fixture(url, dir);
  const w = await f.worker("selection");
  w.config.tags = { ...w.config.tags, agents: ["claude", "pi"] };
  try {
    const id = await f.submit("slot-selection", { required_tags: { agents: [agent] } });
    w.start();
    const report = await until(async () => (await f.calls()).find((call) => call.path.endsWith("/agent-session")), "job_started");
    equal(JSON.parse(report.body).agent, agent, "§5.7 selected agent");
    const row = must((await f.state(id, "running")).executions[0], "started execution");
    equal(row.agent, agent, "§5.7 recorded agent");
  } finally {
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
    equal(
      await git(f.upstream.bare, "diff", "--no-renames", "--diff-filter=D", "--name-only", f.upstream.c2, tip),
      "",
      "publisher deleted a file",
    );
  } finally {
    await w.dispose();
  }
}

async function publisherDeletion(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("publisher-deletion");
  const received = join(dir, "received");
  writeFileSync(join(w.home, "omit-file"), "");
  writeFileSync(join(f.upstream.bare, "hooks", "post-receive"), `#!/bin/sh\ncat >> '${received}'\n`, { mode: 0o700 });
  try {
    const id = await f.submit("takeover-deletion");
    w.start();
    await until(() => existsSync(join(w.home, "omitted")), "publisher made a commit omitting a.txt");
    const status = await until(
      async () => {
        const { job } = await f.job(id);
        return job.status === "completed" || job.status === "failed" ? job.status : undefined;
      },
      "settlement after publisher deletion",
      16000,
    );
    const pushes = existsSync(received) ? readFileSync(received, "utf8").trim().split("\n") : [];
    for (const push of pushes) {
      const tip = must(push.split(" ")[1], "pushed commit");
      equal(
        await git(f.upstream.bare, "diff", "--no-renames", "--diff-filter=D", "--name-only", f.upstream.c2, tip),
        "",
        "worker pushed a publisher deletion",
      );
    }
    if (status === "completed") {
      ok(pushes.length, "job work was discarded");
      await git(f.upstream.bare, "cat-file", "-e", `${await f.tip()}:takeover.txt`);
    }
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
    if (result.reason === "completed") equal(result.summary, pr.body, "§5.10 result and PR must carry the same final message");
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
    equal(await git(f.upstream.bare, "show", `${commit}:a.txt`), "2", "publisher removed unrelated work");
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
    equal(f.prs().find((pr) => pr.url === draft.pr)?.draft, false, "completed PR must be ready");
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
    equal(f.prs().find((pr) => pr.url === draft.url)?.draft, false, "completed target PR must be ready");
    const followup = await f.submit("question", { target_pr: result.pr });
    const pending = (await f.state(followup, "input_required")).executions[0]?.result;
    ok(pending?.reason === "input_required" && pending.pr === result.pr);
    equal(f.prs().find((pr) => pr.url === result.pr)?.draft, true, "target PR awaiting input must be a draft");
  } finally {
    await w.dispose();
  }
}

async function localCheckpoint(url: string, dir: string, io: "diff" | "missing" | "read" | "driver") {
  const f = await fixture(url, dir);
  const w = await f.worker(`local-${io}`, { io });
  const task = io === "diff" ? "takeover-small" : "failed-session";
  try {
    const id = await f.submit(task);
    w.start();
    const execution = await until(async () => (await f.job(id)).executions[0], "worker grant");
    const prefix = `/executions/${execution.id}/`;
    const upload = await until(
      async () => {
        const requests = (await f.calls()).filter((call) => call.path.startsWith(prefix));
        const stored = requests.find((call) => archive(call.path) && call.status === 200);
        if (!stored)
          ok(
            !requests.some(
              (call) => call.path.endsWith("/result") || call.path.endsWith("/branch-pushed") || call.path.endsWith("/published"),
            ),
            "§5.14 publication or finish before checkpoint storage",
          );
        return stored;
      },
      "temporary local failure cleared; checkpoint uploaded",
      30_000,
    );
    const response = await fetch(`${url}/fixture-checkpoint/${execution.id}`);
    equal(response.status, 200);
    await checkLocalArchive(new Uint8Array(await response.arrayBuffer()), task, execution.id);
    const settled = await f.state(id, io === "diff" ? "completed" : "failed");
    const requests = (await f.calls()).filter((call) => call.path.startsWith(prefix));
    for (const call of requests) {
      if (call.method === "PUT" && archive(call.path)) {
        ok(call.body, "missing captured checkpoint request");
        await checkLocalArchive(Buffer.from(call.body, "base64"), task, execution.id);
      }
    }
    const finish = must(
      requests.find((call) => call.path === `${prefix}result`),
      "finish",
    );
    ok(upload.answeredAt !== undefined && upload.answeredAt <= finish.at, "§5.14 finish overtook checkpoint");
    if (io !== "diff") equal(settled.executions[0]?.result?.summary, "harness error");
    if (io === "driver") await until(() => !existsSync(w.workspace(execution.id)), "workspace removal");
    const events = readFileSync(join(w.home, "io"), "utf8").trim().split("\n");
    if (io === "driver") {
      const destroyed = events.indexOf(`destroy ${execution.id}`);
      ok(destroyed > 0 && events.slice(0, destroyed).includes(`checkpoint ${execution.id}`), "§5.13 destroy before driver checkpoint");
    } else deepStrictEqual(events, [io, io, io, io], "fault did not reach the worker");
  } finally {
    await w.dispose();
  }
}

async function largeMessage(url: string, dir: string, task: "large-result" | "large-question" | "large-failure") {
  const f = await fixture(url, dir);
  const w = await f.worker(task);
  try {
    const id = await f.submit(task);
    if (task === "large-result") writeFileSync(join(w.home, "long-publication"), "");
    w.start();
    const execution = await until(async () => (await f.job(id)).executions.find((e) => e.result), task, 16000);
    const result = must(execution.result, "stored result");
    const question = task === "large-question";
    const failed = task === "large-failure";
    equal(result.reason, question ? "input_required" : failed ? "failed" : "completed", task);
    const original = question ? "q".repeat(3_600_000) : "r".repeat(7_200_000);
    if (result.reason === "input_required") ok(result.question.text === original, "question text changed");
    ok(result.summary === (question || failed ? original : "p".repeat(7_200_000)), `${task}: summary changed`);
    const response = await fetch(`${url}/fixture-checkpoint/${execution.id}`);
    equal(response.status, 200);
    const files = await checkpointFiles(new Uint8Array(await response.arrayBuffer()));
    ok(files.result?.includes(original), `${task}: original agent message missing from checkpoint`);
  } finally {
    await w.dispose();
  }
}

async function unusableMessage(url: string, dir: string, task: "oversize-result" | "oversize-question" | "empty-question") {
  const f = await fixture(url, dir);
  const w = await f.worker(task);
  try {
    const id = await f.submit(task);
    w.start();
    const execution = await until(async () => (await f.job(id)).executions.find((e) => e.result), task, 16_000);
    ok(
      w.starts().some((line) => line.startsWith(`${task}:start:`)),
      `${task}: agent did not start`,
    );
    const result = must(execution.result, "stored result");
    equal(result.reason, "failed", `${task}: §5.3 unusable outcome`);
    ok(result.summary.trim(), `${task}: missing failure reason`);
    equal((await f.job(id)).job.status, "failed");
  } finally {
    await w.dispose();
  }
}

async function publicationRetries(url: string, dir: string, mode: "exhaust" | "merge" | "restart") {
  const f = await fixture(url, dir);
  const w = await f.worker("publish-retries");
  const recover = mode === "merge";
  const competing = recover ? await git(f.upstream.bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "competing push") : "";
  const log = join(dir, "attempts");
  writeFileSync(
    join(f.upstream.bare, "hooks", "update"),
    `#!/bin/sh
set -eu
ref=$1 old=$2 new=$3
printf '%s\\n' "$new" >> '${log}'
${
  recover
    ? `count=$(wc -l < '${log}')
if [ "$count" -eq 2 ]; then
  git update-ref "$ref" ${competing} "$old"
  printf '%s' ${competing} > '${join(w.home, "merge-tip")}'
fi
[ "$count" -ge 6 ]`
    : "exit 1"
}
`,
    { mode: 0o700 },
  );
  try {
    const id = await f.submit("takeover-retry");
    w.start();
    if (mode === "restart") {
      // The second push proves the first failed. The second may still be in flight at the crash.
      await until(() => existsSync(log) && readFileSync(log, "utf8").trim().split("\n").length >= 2, "second refused push");
      await w.stop("SIGKILL");
      w.start();
    }
    const state = await f.state(id, recover ? "completed" : "failed", "publishing");
    const attempts = readFileSync(log, "utf8").trim().split("\n");
    if (mode === "restart") ok(attempts.length === 4 || attempts.length === 5, `restart reset retries: ${attempts.length} pushes`);
    else equal(attempts.length, recover ? 6 : 4, "§5.3 initial push and three retries per successful merge");
    equal(f.prs().length, recover ? 1 : 0);
    if (recover) {
      const tip = await f.tip();
      equal(tip, attempts[5]);
      await git(f.upstream.bare, "merge-base", "--is-ancestor", competing, tip);
    } else ok(state.executions[0]?.result?.summary, "missing publishing failure reason");
  } finally {
    await w.dispose();
  }
}

async function processRecord(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("process-record");
  try {
    const id = await f.submit("restart");
    for (const suffix of ["/publishing", "/result"]) await fault(url, w, { method: "PUT", suffix, mode: "block" });
    w.start();
    const execution = must((await f.state(id, "running")).executions[0], "running session");
    const db = w.db();
    try {
      const snapshot = () =>
        db
          .query<{ pid: number | null; result: string | null }, [string]>(
            "SELECT pid, result FROM runs JOIN executions ON execution_id = id WHERE role = 'job' AND id = ?",
          )
          .get(execution.id);
      const running = snapshot();
      ok(running?.pid);
      writeFileSync(join(w.home, "release-restart"), "");
      await until(async () => (await f.calls()).some((c) => c.path.endsWith("/publishing") && c.status === 503), "blocked publishing");
      const ended = snapshot();
      await w.stop("SIGKILL");
      await command(url, "clear-faults");
      await fault(url, w, { method: "PUT", suffix: "/result", mode: "block" });
      w.start();
      await until(async () => (await f.calls()).some((c) => c.path.endsWith("/result") && c.status === 503), "blocked finish");
      const finished = snapshot();
      ok(finished?.result && finished.pid === null, "§5.9 result recorded without clearing process group ID");
      deepStrictEqual(w.starts(), ["restart:start::"], "restarted an agent with a recorded outcome");
      deepStrictEqual(ended, running, "§5.9 process group ID cleared before final result");
    } finally {
      db.close();
    }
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
  ["explicit-claude", (url, dir) => agentSelection(url, dir, "claude")],
  ["explicit-pi", (url, dir) => agentSelection(url, dir, "pi")],
  ["publisher-deletion", publisherDeletion],
  ["checkpoint-diff-error", (url, dir) => localCheckpoint(url, dir, "diff")],
  ["checkpoint-missing-session", (url, dir) => localCheckpoint(url, dir, "missing")],
  ["checkpoint-read-error", (url, dir) => localCheckpoint(url, dir, "read")],
  ["driver-before-destroy", (url, dir) => localCheckpoint(url, dir, "driver")],
  ["large-result", (url, dir) => largeMessage(url, dir, "large-result")],
  ["large-question", (url, dir) => largeMessage(url, dir, "large-question")],
  ["large-failure", (url, dir) => largeMessage(url, dir, "large-failure")],
  ["oversize-result", (url, dir) => unusableMessage(url, dir, "oversize-result")],
  ["oversize-question", (url, dir) => unusableMessage(url, dir, "oversize-question")],
  ["empty-question", (url, dir) => unusableMessage(url, dir, "empty-question")],
  ["process-record", processRecord],
  ["publication-exhausted", (url, dir) => publicationRetries(url, dir, "exhaust")],
  ["publication-last-retry", (url, dir) => publicationRetries(url, dir, "merge")],
  ["publication-restart", (url, dir) => publicationRetries(url, dir, "restart")],
  ["weighted", (url, dir) => weighted(url, dir, false)],
  ["weighted-shared", (url, dir) => weighted(url, dir, true)],
  ["pr-targets", targetPullRequests],
  ["checkpoint-stream", checkpointStream],
  ["unanswered-claim", unansweredAcquisition],
  ["late-cancel", lateCancel],
  ["stale-discard", staleDiscard],
  ["reconnect", reconnect],
  ["timers", (url, dir) => daemonTimers(url, dir)],
  ["busy-notifications", (url, dir) => daemonTimers(url, dir, true)],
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
  "publisher-deletion",
  "publication-exhausted",
  "publication-last-retry",
  "publication-restart",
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
