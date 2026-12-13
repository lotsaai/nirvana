import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, run, runChecked, safeEnv } from "../src/index.ts";

let tmp: string;
let repo: string;
let counter = 0;

async function git(cwd: string, ...args: string[]) {
  return (await runChecked(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd)).trim();
}

/** Every test gets its own driver root and task id, so tests never depend on each other or on order. */
function fresh() {
  const id = `t${++counter}`;
  return { id, driver: createWorktreeDriver({ root: join(tmp, "ws", id) }) };
}
const create = (f: ReturnType<typeof fresh>) => f.driver.create({ taskId: f.id, repoPath: repo, baseRef: "main" });

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "nirvana-ws-"));
  repo = join(tmp, "repo");
  await runChecked(["git", "init", "-q", "-b", "main", repo], tmp);
  await writeFile(join(repo, "README.md"), "hi\n");
  await writeFile(join(repo, ".gitignore"), "*.ignored\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("create", () => {
  test("checks out agent/<taskId> from baseRef", async () => {
    const f = fresh();
    const ws = await create(f);
    expect(ws.branch).toBe(`agent/${f.id}`);
    expect(ws.path).toBe(join(tmp, "ws", f.id, f.id));
    expect(ws.baseSha).toBe(await git(repo, "rev-parse", "main"));
    expect(existsSync(join(ws.path, "README.md"))).toBe(true);
    expect(await git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(ws.branch);
    const r = await f.driver.exec(ws, ["git", "status", "--porcelain"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(JSON.parse(JSON.stringify(ws))).toEqual(ws);
  });

  test("refuses to reuse an existing task, leaving the original intact", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "keep.txt"), "x\n");
    await expect(create(f)).rejects.toThrow(/workspace path already exists/);
    expect(existsSync(join(ws.path, "keep.txt"))).toBe(true);
    expect(await git(repo, "branch", "--list", ws.branch)).toContain(ws.branch);
  });

  test("rejects unsafe task ids", async () => {
    const { driver } = fresh();
    for (const bad of ["../x", "a/b", "", "-x", "a b", "x.lock"]) {
      await expect(driver.create({ taskId: bad, repoPath: repo, baseRef: "main" })).rejects.toThrow(/invalid task id/);
    }
  });

  test("rejects an unknown base ref", async () => {
    const f = fresh();
    await expect(f.driver.create({ taskId: f.id, repoPath: repo, baseRef: "nope" })).rejects.toThrow(/rev-parse.*failed/);
    expect(existsSync(join(tmp, "ws", f.id, f.id))).toBe(false);
  });

  test("a base ref that looks like an option is rejected, not interpreted", async () => {
    const f = fresh();
    await expect(
      f.driver.create({ taskId: f.id, repoPath: repo, baseRef: "--output=/tmp/x" }),
    ).rejects.toThrow(/rev-parse.*failed/);
    expect(existsSync(join(tmp, "ws", f.id, f.id))).toBe(false);
  });

  test("ignores GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE from the worker", async () => {
    const f = fresh();
    const saved = { d: process.env.GIT_DIR, w: process.env.GIT_WORK_TREE, i: process.env.GIT_INDEX_FILE };
    process.env.GIT_DIR = join(tmp, "nonexistent.git");
    process.env.GIT_WORK_TREE = join(tmp, "nonexistent-wt");
    process.env.GIT_INDEX_FILE = join(tmp, "nonexistent-index");
    try {
      const ws = await create(f);
      expect(await git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(ws.branch);
      await f.driver.destroy(ws, { deleteBranch: true });
      expect(existsSync(ws.path)).toBe(false);
    } finally {
      for (const [k, v] of [["GIT_DIR", saved.d], ["GIT_WORK_TREE", saved.w], ["GIT_INDEX_FILE", saved.i]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe("destroy", () => {
  test("removes the worktree and keeps the branch unless asked", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "dirty.txt"), "uncommitted\n");
    await f.driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(await git(repo, "branch", "--list", ws.branch)).toContain(ws.branch);
  });

  test("deleteBranch removes the branch and is idempotent (absent branch is not an error)", async () => {
    const f = fresh();
    const ws = await create(f);
    await f.driver.destroy(ws, { deleteBranch: true });
    expect(await git(repo, "branch", "--list", ws.branch)).toBe("");
    await f.driver.destroy(ws, { deleteBranch: true });
  });

  test("propagates a real git failure instead of reporting success", async () => {
    const f = fresh();
    const ws = await create(f);
    await f.driver.destroy(ws);
    await expect(f.driver.destroy({ ...ws, repoPath: tmp }, { deleteBranch: true })).rejects.toThrow(
      /failed/,
    );
  });

  test("refuses to drop uncommitted work unless discardChanges is set", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "scratch.txt"), "unsaved\n");
    await expect(f.driver.destroy(ws)).rejects.toThrow(/uncommitted, untracked or ignored files/);
    expect(existsSync(join(ws.path, "scratch.txt"))).toBe(true);
    await f.driver.destroy(ws, { discardChanges: true, deleteBranch: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("refuses when the only extra files are git-ignored", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "local.ignored"), "secret config\n");
    expect(await git(ws.path, "status", "--porcelain")).toBe(""); // plain status hides it
    await expect(f.driver.destroy(ws)).rejects.toThrow(/uncommitted, untracked or ignored files[\s\S]*local\.ignored/);
    expect(existsSync(join(ws.path, "local.ignored"))).toBe(true);
    await f.driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("without discardChanges, worktree remove is not forced (a locked worktree survives)", async () => {
    const f = fresh();
    const ws = await create(f);
    await git(repo, "worktree", "lock", ws.path);
    await expect(f.driver.destroy(ws)).rejects.toThrow(/worktree remove.*failed/);
    expect(existsSync(ws.path)).toBe(true);
    await git(repo, "worktree", "unlock", ws.path);
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
  });

  test("refuses when HEAD has commits not reachable from the branch (detached HEAD)", async () => {
    const f = fresh();
    const ws = await create(f);
    await git(ws.path, "checkout", "-q", "--detach");
    await writeFile(join(ws.path, "new.txt"), "work\n");
    await git(ws.path, "add", ".");
    await git(ws.path, "commit", "-q", "-m", "orphan-to-be");
    const head = await git(ws.path, "rev-parse", "HEAD");
    await expect(f.driver.destroy(ws)).rejects.toThrow(/not reachable from agent\//);
    expect(existsSync(ws.path)).toBe(true);
    // Opting in discards the worktree; the commit is then only recoverable by sha.
    await f.driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
  });

  test("allows a clean detached HEAD whose commits are on the branch", async () => {
    const f = fresh();
    const ws = await create(f);
    await git(ws.path, "checkout", "-q", "--detach");
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
  });

  test("allows destroy when work is committed on the branch", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "done.txt"), "ok\n");
    await git(ws.path, "add", ".");
    await git(ws.path, "commit", "-q", "-m", "work");
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
    expect(await git(repo, "log", "--format=%s", "-1", ws.branch)).toBe("work");
  });
});

describe("exec", () => {
  test("does not leak the worker's environment", async () => {
    const f = fresh();
    const ws = await create(f);
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await f.driver.exec(ws, ["env"], { EXTRA_VAR: "ok" });
      expect(r.code).toBe(0);
      expect(r.timedOut).toBe(false);
      expect(r.truncated).toBe(false);
      expect(r.stdout).not.toContain("NIRVANA_TEST_SECRET");
      expect(r.stdout).toContain("EXTRA_VAR=ok");
      expect(r.stdout).toContain("PATH=");
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
    }
  });

  test("run() defaults to safeEnv, not the full process env", async () => {
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await run(["env"], tmp);
      expect(r.stdout).not.toContain("NIRVANA_TEST_SECRET");
      expect(r.stdout).toContain("PATH=");
      expect(safeEnv()).not.toHaveProperty("NIRVANA_TEST_SECRET");
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
    }
  });

  test("times out: kills the command and its descendants, and says so", async () => {
    const f = fresh();
    const ws = await create(f);
    const marker = join(tmp, `child-${f.id}.pid`);
    const started = Date.now();
    // The shell backgrounds a grandchild that holds the pipes open; the group kill must reach it.
    const r = await f.driver.exec(ws, ["sh", "-c", `sleep 30 & echo $! > ${marker}; wait`], undefined, { timeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("timed out after 300ms");
    const pid = Number((await Bun.file(marker).text()).trim());
    await Bun.sleep(100);
    expect(() => process.kill(pid, 0)).toThrow(); // grandchild is gone
  });

  test("truncates output per stream with a marker", async () => {
    const f = fresh();
    const ws = await create(f);
    const r = await f.driver.exec(ws, ["sh", "-c", "head -c 5000 /dev/zero | tr '\\0' a; head -c 10 /dev/zero | tr '\\0' b >&2"], undefined, {
      maxOutputBytes: 100,
    });
    expect(r.code).toBe(0);
    expect(r.truncated).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(r.stdout.startsWith("a".repeat(100))).toBe(true);
    expect(r.stdout).toContain("[output truncated]");
    expect(r.stdout.length).toBeLessThan(200);
    expect(r.stderr).toBe("b".repeat(10)); // under the cap: untouched
  });

  test("default output cap is 1 MiB", async () => {
    const r = await run(["sh", "-c", "head -c 3000000 /dev/zero | tr '\\0' a"], tmp);
    expect(r.truncated).toBe(true);
    expect(r.stdout.length).toBeLessThan(1024 * 1024 + 100);
  });
});
