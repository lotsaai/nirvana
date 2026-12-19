import { must } from "../src/must.ts";
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHarness, type Harness } from "@nirvana/nirvanad/test-utils";
import { createWorkspaceManager, mirrorPath, workerDir } from "../src/index.ts";
import { boot, prompt, reapAndRemove, type Booted, type BootOptions } from "./daemon-utils.ts";
import { git, isolateHome, makeUpstream, noGit, noJj, type Upstream } from "./helpers.ts";
import { alive, canary, gone, waitFor } from "./utils.ts";

// The whole daemon (supervisor, child, transport) against the real control plane from PR2: real WebSocket on
// loopback, real control.db, real git and jj where a workspace matters. Offline.

setDefaultTimeout(60_000);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
beforeAll(async () => {
  if (noGit) return;
  home = await isolateHome();
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

async function setup(o: { cp?: Parameters<typeof startHarness>[0]; slots?: number } = {}) {
  const h = await startHarness({ leaseTtlMs: 30_000, ...o.cp });
  const dir = mkdtempSync(join(tmpdir(), "nirvana-dcp-"));
  const r = await h.admin.request({ t: "worker.add", tags: [], runners: ["claude"], capacity: { slots: o.slots ?? 1 } });
  expect(r.ok).toBe(true);
  const booted: Booted[] = [];
  cleanup.push(async () => {
    for (const d of booted) await d.crash().catch(() => {});
    await h.stop();
    await reapAndRemove(dir);
  });
  return {
    h,
    dir,
    token: r.token as string,
    workerId: r.worker_id as string,
    boot(b: Partial<BootOptions> = {}) {
      const d = boot({ cpUrl: h.url, dir, ...b, config: { token: r.token as string, ...b.config } });
      booted.push(d);
      return d;
    },
  };
}
const cpTask = (h: Harness, taskId: string) =>
  (h.sqlite.query("select status from tasks where id = ?").get(taskId) as { status: string }).status;
const sessionOf = (h: Harness, taskId: string) =>
  h.sqlite.query("select id, status, result from sessions where task_id = ? order by created_at desc").get(taskId) as {
    id: string;
    status: string;
    result: string | null;
  } | null;
/** Events the control plane stored for the task's latest session. */
const storedCount = (h: Harness, taskId: string) => {
  const s = sessionOf(h, taskId);
  return s ? (h.sqlite.query("select count(*) n from events where session_id = ?").get(s.id) as { n: number }).n : 0;
};

for (const [prefer, skip] of [
  ["jj", noJj],
  ["worktree", noGit],
] as const) {
  describe.skipIf(!!skip)(`#7 checkpoint before the result (${prefer} driver)`, () => {
    test("agent/<id> is at the agent's finished commit when the control plane first sees the task done; the workspace is kept", async () => {
      const s = await setup();
      const config = { dataDir: s.dir, name: "w1" };
      const d = s.boot({ workspaces: createWorkspaceManager({ dataDir: workerDir(config), prefer }) });
      await d.start();
      const taskId = await s.h.createTask({ repo: up.bare, base_ref: "main", prompt: prompt({ events: 2, commit: "agent.txt" }) });
      await waitFor(() => cpTask(s.h, taskId) === "done", "the task to be done");
      // the moment `done` is visible the output branch must already be there
      const mirror = mirrorPath(workerDir(config), up.bare);
      const ws = must(d.store.forTask(taskId)[0], "d.store.forTask(taskId)[0]").workspace as { path: string; branch: string };
      const head = await git(ws.path, "rev-parse", "HEAD");
      expect(await git(mirror, "rev-parse", `refs/heads/${ws.branch}`)).toBe(head);
      expect(head).not.toBe(up.c2); // a new commit on top of the base
      expect(await git(mirror, "show", `${ws.branch}:agent.txt`)).toContain(taskId);
      expect(existsSync(ws.path)).toBe(true); // retained: nothing cleans up automatically
    });
  });
}

describe("#9 credentials", () => {
  test("a canary credential echoed in result.json and in an event appears in neither the outbox nor the control plane", async () => {
    const s = await setup();
    const credential = canary("cred");
    const { fakeWorkspaces } = await import("./daemon-utils.ts");
    const d = s.boot({
      workspaces: fakeWorkspaces(s.dir),
      config: { credentialEnv: ["WORKER_CREDENTIAL"] },
      env: { WORKER_CREDENTIAL: credential },
    });
    await d.start();
    const taskId = await s.h.createTask({ prompt: prompt({ events: 2, echoEnv: ["WORKER_CREDENTIAL"] }) });
    await waitFor(() => cpTask(s.h, taskId) === "done", "done");
    const row = must(d.store.forTask(taskId)[0], "d.store.forTask(taskId)[0]");
    // the child really did echo it (so the test is not vacuous) ...
    expect(readFileSync(join(row.dir, "result.json"), "utf8")).toContain(credential);
    expect(readFileSync(join(row.dir, "events.jsonl"), "utf8")).toContain(credential);
    // ... and it reached neither store
    const outboxDump =
      JSON.stringify(d.sqlite.query("select type, payload from outbox").all()) +
      JSON.stringify(d.sqlite.query("select state from sessions").all());
    const cpDump = JSON.stringify([
      s.h.sqlite.query("select type, payload from events").all(),
      s.h.sqlite.query("select result from sessions").all(),
    ]);
    for (const dump of [outboxDump, cpDump]) expect(dump).not.toContain(credential);
    expect(cpDump).toContain("[redacted]");
  });
});

describe("stale writer", () => {
  test("daemon down past the TTL, sweep, second claim, old daemon restarts: its group is killed and nothing of it reaches the transcript", async () => {
    let clock = Date.now();
    const s = await setup({ cp: { now: () => clock, leaseTtlMs: 30_000 } });
    const { fakeWorkspaces } = await import("./daemon-utils.ts");
    const d1 = s.boot({ workspaces: fakeWorkspaces(s.dir) });
    await d1.start();
    const taskId = await s.h.createTask({ prompt: prompt({ events: 1_000_000, intervalMs: 1 }) });
    const first = await waitFor(() => d1.store.forTask(taskId)[0], "the claim");
    await waitFor(() => storedCount(s.h, taskId) >= 5, "some events at the control plane");
    const pid = must(must(d1.store.get(first.id), "d1.store.get(first.id)").pid, "value");
    await d1.crash(); // the daemon is down; its child keeps writing the log
    expect(alive(pid)).toBe(true);
    const committed = storedCount(s.h, taskId);

    // past the TTL: the sweep takes the lease; another worker claims the task
    clock += 31_000;
    const other = await s.h.addWorker();
    s.h.server.tick();
    expect(cpTask(s.h, taskId)).toBe("queued");
    const offer = await other.worker.offer();
    const claim = await other.worker.claim(offer.task_id as string);
    expect(claim.ok).toBe(true);
    const oldSession = first.id;

    // the old daemon comes back
    const d2 = s.boot({ workspaces: fakeWorkspaces(s.dir) });
    await d2.start();
    await waitFor(
      () => must(d2.store.get(oldSession), "d2.store.get(oldSession)").state === "interrupted",
      "the old session to be interrupted",
    );
    await gone(pid); // the old child's group is killed
    await waitFor(() => must(d2.store.get(oldSession), "d2.store.get(oldSession)").pgid === null, "the pgid to be cleared");
    const rows = s.h.sqlite.query("select count(*) n from events where session_id = ?").get(oldSession) as { n: number };
    expect(rows.n).toBe(committed); // exactly what was committed before the daemon went down
    expect(s.h.sqlite.query("select count(*) n from events where session_id = ? and type = 'result'").get(oldSession)).toEqual({ n: 0 });
    expect(s.h.sqlite.query("select status from sessions where id = ?").get(oldSession)).toEqual({ status: "interrupted" });
    expect(d2.outbox.count(oldSession)).toBe(0);
    // the new claim is untouched
    expect(cpTask(s.h, taskId)).toBe("leased");
    const frames = d2.logs.filter((m) => m.includes("interrupted"));
    expect(frames.length).toBeGreaterThan(0);
  });
});

describe("finding 4: recovered work starts only after the control plane confirms the lease", () => {
  /** A daemon that died in `spawning`, before it spawned anything. */
  async function diedBeforeSpawn(s: Awaited<ReturnType<typeof setup>>, startsLog: string) {
    const { fakeWorkspaces } = await import("./daemon-utils.ts");
    let hit!: () => void;
    const reached = new Promise<void>((r) => (hit = r));
    const d1 = s.boot({
      workspaces: fakeWorkspaces(s.dir),
      faults: { at: (p) => (p === "spawning" ? (hit(), new Promise<void>(() => {})) : undefined) },
    });
    await d1.start();
    const taskId = await s.h.createTask({ prompt: prompt({ events: 2, startsLog }) });
    await reached;
    const row = must(d1.store.forTask(taskId)[0], "d1.store.forTask(taskId)[0]");
    expect(row.state).toBe("spawning");
    await d1.crash();
    return { taskId, row, fakeWorkspaces };
  }

  test("a lease the control plane still holds: the recovered spawning row spawns exactly once and finishes", async () => {
    const s = await setup();
    const startsLog = join(s.dir, "starts.log");
    const { taskId, row, fakeWorkspaces } = await diedBeforeSpawn(s, startsLog);
    expect(existsSync(join(row.dir, "child.pid"))).toBe(false);
    const d2 = s.boot({ workspaces: fakeWorkspaces(s.dir) });
    await d2.start();
    await waitFor(() => cpTask(s.h, taskId) === "done", "done");
    expect(readFileSync(startsLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("a lease the control plane has swept: the recovered spawning row is interrupted and no child is ever spawned", async () => {
    let clock = Date.now();
    const s = await setup({ cp: { now: () => clock } });
    const startsLog = join(s.dir, "starts.log");
    const { taskId, row, fakeWorkspaces } = await diedBeforeSpawn(s, startsLog);
    clock += 31_000;
    s.h.server.tick(); // the lease expires and the task is requeued
    expect(cpTask(s.h, taskId)).toBe("queued");
    const d2 = s.boot({ workspaces: fakeWorkspaces(s.dir) });
    await d2.start();
    await waitFor(() => must(d2.store.get(row.id), "d2.store.get(row.id)").state === "interrupted", "the row to be interrupted");
    await Bun.sleep(150); // (not for correctness: gives a wrongly started child time to appear)
    expect(existsSync(startsLog)).toBe(false);
    expect(existsSync(join(row.dir, "child.pid"))).toBe(false);
    expect(d2.store.get(row.id)).toMatchObject({ state: "interrupted", pid: null });
  });
});
