import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, jjHubPath, run, runChecked, safeEnv, type WorktreeDriverOptions } from "../src/index.ts";
import { brand, isolateHome } from "./helpers.ts";

let tmp: string;
let home: Awaited<ReturnType<typeof isolateHome>>;
let repo: string;
let counter = 0;

async function git(cwd: string, ...args: string[]) {
  return (await runChecked(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd)).trim();
}

/** Every test gets its own driver root and job execution id, so tests never depend on each other or on order. */
function fresh(options: Omit<WorktreeDriverOptions, "root"> = {}) {
  const id = `t${++counter}`;
  return { id, driver: createWorktreeDriver({ root: join(tmp, "ws", id), ...options }) };
}
const create = (f: ReturnType<typeof fresh>) => f.driver.create({ executionId: brand(f.id), repoPath: repo, baseRef: "main" });

beforeAll(async () => {
  home = await isolateHome(); // the user's git config must not affect these tests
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
  await home.restore();
});

describe("create", () => {
  test("checks out nirvana-execution-<executionId> from baseRef", async () => {
    const f = fresh();
    const ws = await create(f);
    expect<string>(ws.branch).toBe(`nirvana-execution-${f.id}`);
    expect(ws.path).toBe(join(tmp, "ws", f.id, f.id));
    expect<string>(ws.baseSha).toBe(await git(repo, "rev-parse", "main"));
    expect(existsSync(join(ws.path, "README.md"))).toBe(true);
    expect(await git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(ws.branch);
    const r = await run(["git", "status", "--porcelain"], ws.path);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    expect(JSON.parse(JSON.stringify(ws))).toEqual(ws);
  });

  test("refuses to reuse an existing task, leaving the original intact", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "keep.txt"), "x\n");
    await expect(create(f)).rejects.toThrow(/workspace path already exists/u);
    expect(existsSync(join(ws.path, "keep.txt"))).toBe(true);
    expect(await git(repo, "branch", "--list", ws.branch)).toContain(ws.branch);
  });

  test("rejects unsafe job execution ids", async () => {
    const { driver } = fresh();
    for (const bad of ["../x", "a/b", "", "-x", "a b", "x.lock"]) {
      await expect(driver.create({ executionId: brand(bad), repoPath: repo, baseRef: "main" })).rejects.toThrow(
        /invalid job execution id/u,
      );
    }
  });

  test("rejects an unknown base ref", async () => {
    const f = fresh();
    await expect(f.driver.create({ executionId: brand(f.id), repoPath: repo, baseRef: "nope" })).rejects.toThrow(/rev-parse.*failed/u);
    expect(existsSync(join(tmp, "ws", f.id, f.id))).toBe(false);
  });

  test("a base ref that looks like an option is rejected, not interpreted", async () => {
    const f = fresh();
    await expect(f.driver.create({ executionId: brand(f.id), repoPath: repo, baseRef: "--output=/tmp/x" })).rejects.toThrow(
      /rev-parse.*failed/u,
    );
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
      await f.driver.destroy(ws);
      expect(existsSync(ws.path)).toBe(false);
    } finally {
      for (const [k, v] of [
        ["GIT_DIR", saved.d],
        ["GIT_WORK_TREE", saved.w],
        ["GIT_INDEX_FILE", saved.i],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  // git reads every worktrees/* admin dir during `worktree add`; a concurrent add has created its dir before it has
  // written commondir, and the reader dies with "failed to read .../commondir". The add must wait for it.
  test("an add waits while another add is mid-flight in the same repository", async () => {
    const waiting = Promise.withResolvers<string>();
    const f = fresh({ onLockWait: waiting.resolve });
    const admin = join(repo, ".git", "worktrees", `${f.id}-half`);
    const lock = `${jjHubPath(join(tmp, "ws", f.id), repo)}.worktrees.lock`;
    await mkdir(admin, { recursive: true });
    await writeFile(join(admin, "gitdir"), join(tmp, "nowhere", ".git"));
    await writeFile(join(admin, "HEAD"), "ref: refs/heads/half\n");
    await writeFile(join(admin, "commondir"), "");
    await mkdir(join(lock, ".."), { recursive: true });
    await mkdir(lock);
    try {
      let settled = false;
      const outcome = create(f)
        .then(
          () => "created",
          (e: Error) => e.message,
        )
        .finally(() => void (settled = true));
      expect(await Promise.race([waiting.promise, outcome])).toBe(lock);
      expect(settled).toBe(false);
      await rm(admin, { recursive: true, force: true });
      await rm(lock, { recursive: true, force: true });
      expect(await outcome).toBe("created");
    } finally {
      await rm(admin, { recursive: true, force: true });
      await rm(lock, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("destroy", () => {
  test("reports a failing cleanup prune", async () => {
    const f = fresh();
    const ws = await create(f);
    await f.driver.destroy(ws);
    await expect(f.driver.destroy({ ...ws, repoPath: tmp })).rejects.toThrow(/worktree prune.*failed/u);
  });

  test("reports a locked worktree and retries after unlock", async () => {
    const f = fresh();
    const ws = await create(f);
    await git(repo, "worktree", "lock", ws.path);
    await expect(f.driver.destroy(ws)).rejects.toThrow(/worktree remove.*failed/u);
    expect(existsSync(ws.path)).toBe(true);
    await git(repo, "worktree", "unlock", ws.path);
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
  });
});

describe("run", () => {
  const printEnv = [process.execPath, "-e", "console.log(JSON.stringify(process.env))"];

  test("does not leak the worker's environment", async () => {
    const f = fresh();
    const ws = await create(f);
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await run(printEnv, ws.path, safeEnv({ EXTRA_VAR: "ok" }));
      expect(r.code).toBe(0);
      const env: NodeJS.ProcessEnv = JSON.parse(r.stdout);
      expect(env).not.toHaveProperty("NIRVANA_TEST_SECRET");
      expect(env).toHaveProperty("EXTRA_VAR", "ok");
      expect(env).toHaveProperty("PATH");
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
    }
  });

  test("run() defaults to safeEnv, not the full process env", async () => {
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await run(printEnv, tmp);
      const env: NodeJS.ProcessEnv = JSON.parse(r.stdout);
      expect(env).not.toHaveProperty("NIRVANA_TEST_SECRET");
      expect(env).toHaveProperty("PATH");
      expect(safeEnv()).not.toHaveProperty("NIRVANA_TEST_SECRET");
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
    }
  });

  test("the whole output is returned, however large, and a failure has the command's stderr", async () => {
    const r = await run(
      [process.execPath, "-e", "process.stdout.write('a'.repeat(3000000)); process.stderr.write('b'.repeat(3000000));"],
      tmp,
    );
    expect([r.stdout.length, r.stderr.length]).toEqual([3_000_000, 3_000_000]);
    await expect(runChecked([process.execPath, "-e", "console.error('why'); process.exitCode = 3;"], tmp)).rejects.toThrow(/exit 3.*why/u);
  });
});
