import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTask, mirrorPath, readProcStat, workerDir } from "../src/index.ts";
import { newId } from "@nirvana/protocol";
import { waitForExec } from "./escapees.ts";
import { makeDaemon, waitFor } from "./utils.ts";
import { prompt } from "./daemon-utils.ts";
import { must } from "../src/must.ts";
import { git, isolateHome, makeUpstream, noJj, type Upstream } from "./helpers.ts";
import { FAKE_ADAPTER_MODULE, startStack } from "./stack.ts";

// `workspaced cleanup <task-id>` against a real daemon data directory: task A finishes, task B hangs (its session stays running).

setDefaultTimeout(60_000);
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
beforeAll(async () => {
  if (noJj) return;
  home = await isolateHome();
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

test.skipIf(noJj !== undefined)(
  "cleanup removes a finished task's workspace only, keeps its branch, refuses a live session, rejects an unknown task, and is idempotent",
  async () => {
    const stack = await startStack({
      dir: mkdtempSync(join(tmpdir(), "nirvana-cleanup-")),
      testAdapter: FAKE_ADAPTER_MODULE,
      home: process.env.HOME,
    });
    cleanup.push(() => stack.stop());
    const mirror = mirrorPath(join(stack.dataDir, "worker-w1"), up.bare);
    const wsOf = (id: string) => join(stack.dataDir, "worker-w1", "ws", id);

    const a = await stack.createTask({ title: "a", repo: up.bare, baseRef: "main", prompt: prompt({ events: 1, commit: "a.txt" }) });
    expect(await stack.finished(a, 20_000)).toBe("done");
    await waitFor(() => stack.sessionState(a) === "closed", "A's session to be closed");
    const b = await stack.createTask({ title: "b", repo: up.bare, baseRef: "main", prompt: prompt({ events: 1, mode: "hang" }) });
    await waitFor(() => stack.sessionState(b) === "running" && existsSync(wsOf(b)), "B's session to be running");

    // the live session is refused: non-zero exit, a clear message, nothing removed
    const refused = await stack.cleanup(b);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(`refusing to clean up task ${b}`);
    expect(refused.stderr).toContain("running");
    expect(existsSync(wsOf(b))).toBe(true);

    // an unknown task id
    const unknown = await stack.cleanup("0197c4a0-0000-7000-8000-000000000000");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("has no session on this worker");

    // the finished one: its workspace goes, its branch stays, the other task's workspace is untouched
    const commit = await git(mirror, "rev-parse", `agent/${a}`);
    const done = await stack.cleanup(a);
    expect(done).toMatchObject({ code: 0 });
    expect(existsSync(wsOf(a))).toBe(false);
    expect(await git(mirror, "rev-parse", `agent/${a}`)).toBe(commit);
    expect(existsSync(wsOf(b))).toBe(true);
    expect(stack.sessionState(b)).toBe("running");

    // a second run changes nothing and succeeds
    expect(await stack.cleanup(a)).toMatchObject({ code: 0 });
    expect(existsSync(wsOf(a))).toBe(false);
    expect(await git(mirror, "rev-parse", `agent/${a}`)).toBe(commit);
    expect(existsSync(wsOf(b))).toBe(true);
  },
);

test("cleanup with a missing task id or an unknown command is a usage error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-cleanup-usage-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (...args: string[]) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), ...args], {
      env: { PATH: process.env.PATH ?? "", NIRVANA_WORKER_NAME: "w1", NIRVANA_DATA_DIR: dir },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: await p.exited, stderr: await new Response(p.stderr).text() };
  };
  expect(await run("cleanup")).toMatchObject({ code: 2 });
  expect(await run("bogus")).toMatchObject({ code: 2 });
  const noDb = await run("cleanup", "some-task");
  expect(noDb.code).toBe(1);
  expect(noDb.stderr).toContain("no worker database");
});

// ---- what cleanup must not run under: a live process of the session, or a workspace it has no handle for

/** A final session row on a worker.db in a temp dir, with a (fake) workspace handle; `cleanupTask` refuses before it touches it. */
function finalSession(over: { workspace?: boolean; pgid?: number | null; state?: "interrupted" | "closed" } = {}) {
  const d = makeDaemon({ cpUrl: "ws://127.0.0.1:1/ws", dir: mkdtempSync(join(tmpdir(), "nirvana-cleanup-db-")) });
  cleanup.push(() => d.stop().then(() => rmSync(d.dir, { recursive: true, force: true })));
  const taskId = newId();
  const row = d.seed({ state: "running", taskId });
  const path = join(workerDir(d.config), "ws", taskId);
  if (over.workspace !== false) {
    d.store.recordWorkspace(row.id, {
      driver: "worktree",
      taskId,
      path,
      branch: `agent/${taskId}`,
      repoPath: "/nowhere",
      baseSha: "a".repeat(40),
    });
  }
  d.store.update(row.id, { state: over.state ?? "interrupted", pgid: over.pgid ?? null });
  d.sqlite.close(); // cleanupTask opens its own connection; the daemon's stop() tolerates a closed one
  return { d, row, taskId, path };
}
const sleeper = (env: Record<string, string> = {}, detached = false) => {
  const p = Bun.spawn(["sleep", "300"], {
    env: { PATH: process.env.PATH ?? "", ...env },
    detached,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  const [marker] = Object.entries(env).map(([k, v]) => `${k}=${v}`);
  waitForExec(p.pid, "sleep", marker); // until it has exec'd, /proc shows our own environment
  return p;
};
const killAll = (...ps: ReturnType<typeof sleeper>[]) => cleanup.push(() => ps.forEach((p) => p.kill("SIGKILL")));

test("cleanup refuses while the child published in the session dir is alive, though the row has no pgid", async () => {
  const s = finalSession();
  const child = sleeper({}, true); // detached: leads its own group, like a session child
  killAll(child);
  const st = must(readProcStat(child.pid), "the child's /proc stat");
  const tmp = join(s.row.dir, "child.pid.tmp");
  writeFileSync(tmp, JSON.stringify({ pid: child.pid, pgid: child.pid, pid_start: st.start }));
  linkSync(tmp, join(s.row.dir, "child.pid"));
  await expect(cleanupTask(s.d.config, s.taskId)).rejects.toThrow(new RegExp(`live.*pids? ${child.pid}\\b`, "u"));
});

test("cleanup does not mistake a reused pid for the published child", async () => {
  const s = finalSession();
  const other = sleeper(); // alive, but not the process that was published (wrong start time)
  killAll(other);
  writeFileSync(join(s.row.dir, "child.pid"), JSON.stringify({ pid: other.pid, pgid: other.pid, pid_start: 1 }));
  const err = await cleanupTask(s.d.config, s.taskId).catch((e: Error) => e);
  expect(String(err)).not.toContain(`${other.pid}`);
});

test("cleanup refuses while a process carrying the session marker is alive outside the group", async () => {
  const s = finalSession();
  const tool = sleeper({ NIRVANA_SESSION_ID: s.row.id }); // not in the (absent) session group
  killAll(tool);
  await expect(cleanupTask(s.d.config, s.taskId)).rejects.toThrow(new RegExp(`live.*pids? ${tool.pid}\\b`, "u"));
});

test("a final session without a handle, while the daemon-owned workspace path exists, is refused and nothing is deleted", async () => {
  const s = finalSession({ workspace: false });
  mkdirSync(s.path, { recursive: true });
  writeFileSync(join(s.path, "precious.txt"), "x");
  await expect(cleanupTask(s.d.config, s.taskId)).rejects.toThrow(/exists without a saved handle.*recovery/u);
  expect(existsSync(join(s.path, "precious.txt"))).toBe(true);
});

test("a final session that never had a workspace (and no directory) has nothing to clean up", async () => {
  const s = finalSession({ workspace: false });
  expect(await cleanupTask(s.d.config, s.taskId)).toBeNull();
});

test("cleanup needs only the worker name and the data directory: bad daemon-only settings do not block it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-cleanup-env-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (env: Record<string, string>) => {
    const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"), "cleanup", "t"], {
      env: { PATH: process.env.PATH ?? "", NIRVANA_DATA_DIR: dir, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    return { code: await p.exited, stderr: await new Response(p.stderr).text() };
  };
  const bad = await run({
    NIRVANA_WORKER_NAME: "w1",
    NIRVANA_CP_URL: "http://nope",
    NIRVANA_WORKER_SLOTS: "0",
    NIRVANA_WORKER_RUNNERS: "zzz",
  });
  expect(bad.stderr).toContain("no worker database"); // got past configuration to the actual work
  const noName = await run({});
  expect(noName).toMatchObject({ code: 1 });
  expect(noName.stderr).toContain("NIRVANA_WORKER_NAME");
});
