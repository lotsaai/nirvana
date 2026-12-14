import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mirrorPath } from "../src/index.ts";
import { prompt } from "./daemon-utils.ts";
import { git, isolateHome, makeUpstream, noJj, type Upstream } from "./helpers.ts";
import { FAKE_ADAPTER_MODULE, startStack } from "./stack.ts";
import { waitFor } from "./utils.ts";

// `workerd cleanup <task-id>` against a real daemon data directory: task A finishes, task B hangs (its session stays running).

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
