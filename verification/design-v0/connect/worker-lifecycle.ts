import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { existsSync } from "node:fs";
import type { ExecutionId, Model } from "../../../packages/nirvanad/src/features/contract";
import { EXECUTION_ENV } from "../../../packages/workspaced/src/features/processes";
import { git, must, until } from "./helpers.ts";
import { command, fault, fixture, type Mutant, type Worker } from "./worker-probe.ts";
import { archive } from "./worker-recovery.ts";

function stat(pid: number) {
  if (!existsSync(`/proc/${pid}/stat`)) return undefined;
  const text = Bun.file(`/proc/${pid}/stat`);
  return text.text().then(
    (s) => s.slice(s.lastIndexOf(")") + 2).split(" "),
    () => undefined,
  );
}
async function live(pid: number) {
  const fields = await stat(pid);
  return !!fields?.[0] && !["Z", "X"].includes(fields[0]);
}
async function clean(pid: number, id: ExecutionId) {
  const env = await Bun.file(`/proc/${pid}/environ`)
    .text()
    .catch(() => "");
  if (env.split("\0").includes(`${EXECUTION_ENV}=${id}`)) process.kill(pid, "SIGKILL");
}
const tool = async (w: Worker) => {
  const line = await until(() => w.starts().find((entry) => entry.startsWith("tool:")), "detached tool");
  const pid = Number(line.slice(5));
  ok(Number.isSafeInteger(pid) && pid > 1 && (await live(pid)));
  return pid;
};

export async function resumeLimit(url: string, dir: string, mutant?: Mutant) {
  const f = await fixture(url, dir);
  const w = await f.worker("resume-limit", { mutant });
  try {
    const id = await f.submit("limit");
    w.start();
    await f.state(id, "failed");
    const runs = w.starts().map((line) => line.split(":")[1]);
    const allowed = ["start", ...Array.from({ length: 5 }, () => "resume")];
    deepStrictEqual(runs.slice(0, allowed.length), allowed, "failed before five resumes");
    if (runs[allowed.length] === "resume") throw new Error("sixth resume attempted");
    deepStrictEqual(runs, allowed);
  } finally {
    await w.dispose();
  }
}

export async function cancellation(url: string, dir: string, mutant?: Mutant) {
  const f = await fixture(url, dir);
  const w = await f.worker("cancel", { mutant });
  let pid: number | undefined;
  let execution: ExecutionId | undefined;
  try {
    const id = await f.submit("cancel");
    w.start();
    execution = must((await f.state(id, "running")).executions[0], "running execution").id;
    pid = await tool(w);
    equal((await f.admin.jobs({ id }).patch({ status: "cancelled" })).status, 200);
    const settled = await f.state(id, "cancelled");
    equal(await live(pid), false, "detached process survived cancellation");
    equal(existsSync(w.workspace(execution)), false, "cancel acknowledged before workspace removal");
    equal(settled.executions[0]?.lease.release_reason, "finished");
    deepStrictEqual(f.prs(), []);
    equal(await f.tip(), "");
  } finally {
    await w.dispose();
    if (pid && execution) await clean(pid, execution);
  }
}

export async function checkpointOrder(url: string, dir: string, mutant?: Mutant) {
  const f = await fixture(url, dir);
  const w = await f.worker("checkpoint-order", { mutant });
  try {
    await fault(url, w, { method: "PUT", suffix: "/checkpoint", mode: "delay-ack" });
    const id = await f.submit("no-changes");
    w.start();
    const finish = await until(
      async () => (await f.calls()).find((c) => c.path.endsWith("/result") && c.method === "PUT"),
      "finish request",
    );
    const prefix = finish.path.slice(0, -"result".length);
    const uploaded = await until(
      async () => (await f.calls()).find((c) => c.path.startsWith(prefix) && archive(c.path) && c.method === "PUT" && c.status === 200),
      "successful checkpoint upload",
    );
    ok(
      uploaded.upstreamStatus === 200 && uploaded.answeredAt !== undefined && uploaded.answeredAt - uploaded.at >= 900,
      "checkpoint delay missing",
    );
    ok(uploaded.answeredAt <= finish.at, "finish sent before checkpoint acknowledgement");
    await f.state(id, "completed");
    equal(await f.tip(), "");
    deepStrictEqual(f.prs(), []);
  } finally {
    await w.dispose();
  }
}

export async function lateCancel(url: string, dir: string) {
  const f = await fixture(url, dir);
  const w = await f.worker("late-cancel");
  try {
    await fault(url, w, { method: "PUT", suffix: "/publishing", mode: "block" });
    const id = await f.submit("takeover-late-cancel");
    w.start();
    const blocked = await until(
      async () => (await f.calls()).find((c) => c.path.endsWith("/publishing") && c.status === 503),
      "durable agent end before publishing",
    );
    const cancelling = await f.admin.jobs({ id }).patch({ status: "cancelled" });
    equal(cancelling.data?.status, "cancelling");
    await command(url, "clear-faults");
    const completed = await f.state(id, "completed");
    equal(completed.executions.length, 1);
    equal(blocked.path, `/executions/${completed.executions[0]?.id}/publishing`);
    equal(await git(f.upstream.bare, "show", `${await f.tip()}:takeover.txt`), completed.executions[0]?.id);
    equal(f.prs().length, 1);
  } finally {
    await w.dispose();
  }
}

export async function unansweredAcquisition(url: string, dir: string, mutant?: Mutant) {
  const f = await fixture(url, dir);
  const w = await f.worker("unanswered", { timers: true, mutant });
  try {
    const id = await f.submit("unanswered");
    await fault(url, w, { method: "POST", suffix: "/leases", mode: "lose-nonempty", remaining: 1 });
    await fault(url, w, { method: "POST", suffix: "/leases", mode: "lose", remaining: 2 });
    w.start();
    const lost = await until(
      async () =>
        (await f.calls()).find(
          (c) =>
            c.path === "/leases" && c.upstreamStatus === 200 && c.status === undefined && c.response && c.response.includes("lease_id"),
        ),
      "nonempty claim committed without an answer",
    );
    const grant: Model["acquired"] = JSON.parse(must(lost.response, "lost body"));
    const abandoned = must(grant.leases[0], "abandoned lease");
    equal(grant.leases.length, 1);
    equal(abandoned.job.id, id);
    const attempts = await until(async () => {
      const requests = (await f.calls()).filter((c) => c.path === "/leases" || c.path === "/socket");
      return requests.length >= 3 ? requests : undefined;
    }, "first action after unanswered acquisition");
    const retry = must(attempts[2], "first retry");
    equal(retry.path, "/leases", "missing first acquisition retry");
    equal(retry.body, lost.body);
    ok(retry.at - lost.at >= 2000, "retried before request timeout");
    const beforeExpiry = await f.job(id);
    equal(beforeExpiry.job.status, "leased");
    equal(beforeExpiry.executions.length, 1);
    deepStrictEqual(w.starts(), [], "unanswered grant started locally");
    ok(!(await f.calls()).some((c) => c.path === `/leases/${abandoned.lease_id}`));
    const retried = await until(async () => {
      const calls = (await f.calls()).filter((call) => call.path === "/leases");
      return calls[2]?.status === 503 ? calls : undefined;
    }, "second acquisition retry");
    equal(retried[2]?.body, lost.body);
    const ordered = (await f.calls()).filter((call) => call.path === "/leases" || call.path === "/socket");
    deepStrictEqual(
      ordered.slice(0, 4).map((call) => call.path),
      ["/socket", "/leases", "/leases", "/leases"],
    );
    equal(ordered[2]?.status, 503);
    equal(ordered[3]?.status, 503);
    await f.tick(grant.lease_ttl);
    const { executions } = await f.state(id, "completed");
    equal(executions.length, 2);
    const lostRow = must(
      executions.find((e) => e.id === abandoned.execution_id),
      "abandoned execution",
    );
    equal(lostRow.result, null);
    equal(lostRow.agent_session_id, null);
    equal(lostRow.lease.release_reason, "reassigned");
    const winner = must(
      executions.find((e) => e.id !== lostRow.id),
      "reclaimed execution",
    );
    equal(winner.lease.release_reason, "finished");
    deepStrictEqual(w.starts(), ["unanswered:start::"]);
    for (const call of (await f.calls()).filter((c) => c.path === "/leases")) {
      deepStrictEqual(
        Object.keys(JSON.parse(call.body)).sort(),
        ["capacity", "execution_ids", "slots", "tags"],
        "acquisition body contains an idempotency key or unexpected field",
      );
    }
  } finally {
    await w.dispose();
  }
}

export async function staleDiscard(url: string, dir: string) {
  const f = await fixture(url, dir);
  const old = await f.worker("stale-old", { timers: true });
  const replacement = await f.worker("stale-winner", { timers: true });
  let pid: number | undefined;
  let replacementPid: number | undefined;
  let execution: ExecutionId | undefined;
  let replacementId: ExecutionId | undefined;
  try {
    const id = await f.submit("stale");
    await fault(url, old, { method: "PUT", suffix: "/agent-session", mode: "lose", remaining: 1 });
    old.start();
    const origin = must((await f.state(id, "running")).executions[0], "original execution");
    execution = origin.id;
    pid = await tool(old);
    const report = `/executions/${origin.id}/agent-session`;
    await until(
      async () => (await f.calls()).some((c) => c.path === report && c.upstreamStatus === 200 && c.status === 503),
      "lost start acknowledgement",
    );
    await old.stop();
    ok(await live(pid));
    const db = old.db();
    try {
      ok(db.query("SELECT 1 FROM reports WHERE execution_id = ?").get(origin.id), "start must be durable during disconnect");
      await f.tick(2);
      replacement.start();
      const winner = await until(
        async () => (await f.job(id)).executions.find((e) => e.id !== origin.id && e.agent_session_id),
        "replacement started",
      );
      replacementId = winner.id;
      replacementPid = await tool(replacement);
      const offset = (await f.calls()).length;
      old.start();
      const refused = await until(
        async () => (await f.calls()).slice(offset).find((c) => c.path === report && c.response?.includes('"stale_lease"')),
        "stale pending report answered",
      );
      const ordered = (await f.calls()).slice(offset);
      const renewal = ordered.find((c) => c.path === `/leases/${origin.lease.id}` && c.response?.includes('"stale_lease"'));
      ok(renewal && renewal.at <= refused.at, "drained stale report before lease reconfirmation");
      await until(
        async () =>
          !(await live(must(pid, "old detached process"))) &&
          !existsSync(old.workspace(origin.id)) &&
          !existsSync(old.execution(origin.id)) &&
          !db.query("SELECT 1 FROM reports WHERE execution_id = ?").get(origin.id),
        "stale process, workspace, and journal removal",
      );
      equal((await f.job(id)).executions.find((e) => e.id === origin.id)?.result, null);
      ok(
        !(await f.calls()).some(
          (c) => c.path.startsWith(`/executions/${origin.id}/`) && /\/(?:result|publishing|branch-pushed|published)$/u.test(c.path),
        ),
      );
      ok(await live(replacementPid), "old worker killed replacement tool");
      equal(await f.tip(), "");
      deepStrictEqual(f.prs(), []);
    } finally {
      db.close();
    }
  } finally {
    await old.dispose();
    await replacement.dispose();
    if (pid && execution) await clean(pid, execution);
    if (replacementPid && replacementId) await clean(replacementPid, replacementId);
  }
}

export async function reusedPid(url: string, dir: string, mutant?: Mutant) {
  const f = await fixture(url, dir);
  const stranger = Bun.spawn(["setsid", "sleep", "45"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  const w = await f.worker("reused-pid", { mutant, sentinelPid: stranger.pid });
  let original: number | undefined;
  let execution: ExecutionId | undefined;
  try {
    const id = await f.submit("reused-pid");
    w.start();
    const row = must((await f.state(id, "running")).executions[0], "running execution");
    execution = row.id;
    await w.stop();
    const strangerStart = await until(async () => {
      const fields = await stat(stranger.pid);
      if (Number(fields?.[2]) !== stranger.pid) return undefined;
      return Number(fields?.[19]);
    }, "sentinel process group");
    const db = w.db(false);
    try {
      original = db.query<{ pid: number }, [ExecutionId]>("SELECT pid FROM runs WHERE execution_id = ? AND role = 'job'").get(row.id)?.pid;
      ok(original && original !== stranger.pid);
      await clean(original, row.id);
      await until(async () => !(await live(must(original, "original child"))), "original child gone");
      // Simulate PID reuse without exhausting Linux PID space; the unrelated group is real.
      equal(
        db.run("UPDATE runs SET pid = ?, pid_start = ? WHERE execution_id = ? AND role = 'job'", [stranger.pid, strangerStart + 1, row.id])
          .changes,
        1,
      );
    } finally {
      db.close();
    }
    w.start();
    await f.state(id, "completed");
    equal(await live(stranger.pid), true, "reused PID's unrelated process was signalled");
    deepStrictEqual(w.starts(), ["reused-pid:start::", "reused-pid:resume::"]);
  } finally {
    await w.dispose();
    stranger.kill();
    await stranger.exited;
    if (original && execution) await clean(original, execution);
  }
}
