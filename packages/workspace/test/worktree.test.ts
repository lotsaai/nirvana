import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, jjHubPath, run, runChecked, safeEnv } from "../src/index.ts";
import { collect, GRACE_MS, type CollectControl } from "../src/exec.ts";
import { brand, isolateHome, must } from "./helpers.ts";

let tmp: string;
let home: Awaited<ReturnType<typeof isolateHome>>;
let repo: string;
let counter = 0;

async function git(cwd: string, ...args: string[]) {
  return (await runChecked(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd)).trim();
}

/** Every test gets its own driver root and job execution id, so tests never depend on each other or on order. */
function fresh() {
  const id = `t${++counter}`;
  return { id, driver: createWorktreeDriver({ root: join(tmp, "ws", id) }) };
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
    expect(ws.branch).toBe(`nirvana-execution-${f.id}`);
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
      await f.driver.destroy(ws, { deleteBranch: true });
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
    const f = fresh();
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
      await Bun.sleep(500);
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
    await expect(f.driver.destroy({ ...ws, repoPath: tmp }, { deleteBranch: true })).rejects.toThrow(/failed/u);
  });

  test("a failing cleanup prune is reported even without deleteBranch", async () => {
    const f = fresh();
    const ws = await create(f);
    await f.driver.destroy(ws);
    await expect(f.driver.destroy({ ...ws, repoPath: tmp })).rejects.toThrow(/worktree prune.*failed/u);
  });

  test("refuses to drop uncommitted work unless discardChanges is set", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "scratch.txt"), "unsaved\n");
    await expect(f.driver.destroy(ws)).rejects.toThrow(/uncommitted, untracked or ignored files/u);
    expect(existsSync(join(ws.path, "scratch.txt"))).toBe(true);
    await f.driver.destroy(ws, { discardChanges: true, deleteBranch: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("refuses when the only extra files are git-ignored", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "local.ignored"), "secret config\n");
    expect(await git(ws.path, "status", "--porcelain")).toBe(""); // plain status hides it
    await expect(f.driver.destroy(ws)).rejects.toThrow(/uncommitted, untracked or ignored files[\s\S]*local\.ignored/u);
    expect(existsSync(join(ws.path, "local.ignored"))).toBe(true);
    await f.driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("without discardChanges, worktree remove is not forced (a locked worktree survives)", async () => {
    const f = fresh();
    const ws = await create(f);
    await git(repo, "worktree", "lock", ws.path);
    await expect(f.driver.destroy(ws)).rejects.toThrow(/worktree remove.*failed/u);
    expect(existsSync(ws.path)).toBe(true);
    await git(repo, "worktree", "unlock", ws.path);
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
  });

  test("without discardChanges, a file that appears right before removal survives (removal is not forced)", async () => {
    const f = fresh();
    const driver = createWorktreeDriver({
      root: join(tmp, "ws", f.id),
      beforeRemove: async (w) => void (await writeFile(join(w.path, "late.txt"), "raced in\n")),
    });
    const ws = await driver.create({ executionId: brand(f.id), repoPath: repo, baseRef: "main" });
    await expect(driver.destroy(ws)).rejects.toThrow(/worktree remove.*failed/u);
    expect(existsSync(join(ws.path, "late.txt"))).toBe(true);
    await driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("refuses when a tracked file is skip-worktree or assume-unchanged, even though status hides its edits", async () => {
    const f = fresh();
    const ws = await create(f);
    await writeFile(join(ws.path, "a.txt"), "a\n");
    await writeFile(join(ws.path, "b.txt"), "b\n");
    await git(ws.path, "add", ".");
    await git(ws.path, "commit", "-q", "-m", "two files");
    for (const [file, flag] of [
      ["a.txt", "--skip-worktree"],
      ["b.txt", "--assume-unchanged"],
    ] as const) {
      await git(ws.path, "update-index", flag, file);
      await writeFile(join(ws.path, file), "hidden edit\n");
      expect(await git(ws.path, "status", "--porcelain")).toBe(""); // status cannot see it
      await expect(f.driver.destroy(ws)).rejects.toThrow(/skip-worktree|assume-unchanged/u);
      expect(existsSync(ws.path)).toBe(true);
      expect(await Bun.file(join(ws.path, file)).text()).toBe("hidden edit\n");
      await git(ws.path, "update-index", flag.replace("--", "--no-"), file);
      await git(ws.path, "checkout", "--", file);
    }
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
    await expect(f.driver.destroy(ws)).rejects.toThrow(/not reachable from nirvana-execution-/u);
    expect(existsSync(ws.path)).toBe(true);
    // Opting in discards the worktree; the commit is then only recoverable by sha.
    await f.driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(head).toMatch(/^[0-9a-f]{40}$/u);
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

describe("run", () => {
  test("does not leak the worker's environment", async () => {
    const f = fresh();
    const ws = await create(f);
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await run(["env"], ws.path, safeEnv({ EXTRA_VAR: "ok" }));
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
    const ready = join(tmp, `ready-${f.id}`);
    const beat = join(tmp, `beat-${f.id}`);
    // A grandchild keeps running and holds the pipes open, writing a heartbeat; the group kill must stop it.
    const script = `(while :; do date +%s%N > ${beat}; sleep 0.05; done) & echo up > ${ready}; wait`;
    const started = Date.now();
    const pending = run(["sh", "-c", script], ws.path, undefined, { timeoutMs: 1000 });
    while (!existsSync(ready) || !existsSync(beat)) await Bun.sleep(10); // child is up and beating
    const r = await pending;
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.timedOut).toBe(true);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain("timed out after 1000ms");
    const last = await Bun.file(beat).text();
    await Bun.sleep(400);
    expect(await Bun.file(beat).text()).toBe(last); // nothing is writing any more
  });

  test("times out promptly even if a process outside the group holds the pipes open", async () => {
    const f = fresh();
    const ws = await create(f);
    const marker = join(tmp, `setsid-${f.id}.pid`);
    const started = Date.now();
    let r;
    try {
      // setsid moves sleep into its own session, so the group kill cannot reach it; the shell then exits.
      r = await run(["sh", "-c", `setsid sleep 30 & echo $! > ${marker}`], ws.path, undefined, { timeoutMs: 300 });
    } finally {
      try {
        process.kill(Number((await Bun.file(marker).text()).trim()), "SIGKILL");
      } catch {}
    }
    expect(Date.now() - started).toBeLessThan(300 + GRACE_MS + 1500);
    expect(r.timedOut).toBe(true); // r.code may well be 0 here: the shell itself exited cleanly
  });

  test("a genuine stream read error is propagated, not reported as captured output", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("partial"));
      },
      pull(c) {
        c.error(new Error("pipe broke"));
      },
    });
    await expect(collect(stream, 1024)).rejects.toThrow(/pipe broke/u);
  });

  test("a read cancelled by the runner is not an error", async () => {
    const stream = new ReadableStream<Uint8Array>({ pull: () => new Promise(() => {}) });
    const ctl: CollectControl = { cancelled: false };
    const done = collect(stream, 1024, ctl);
    await Bun.sleep(10);
    ctl.cancelled = true;
    await must(ctl.reader, "the stream reader").cancel();
    expect((await done).text).toBe("");
  });

  test("truncates output per stream with a marker", async () => {
    const f = fresh();
    const ws = await create(f);
    const r = await run(["sh", "-c", "head -c 5000 /dev/zero | tr '\\0' a; head -c 10 /dev/zero | tr '\\0' b >&2"], ws.path, undefined, {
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

describe("truncated git output fails closed", () => {
  test("runChecked throws when output was truncated", async () => {
    await expect(
      runChecked(["sh", "-c", "head -c 5000 /dev/zero | tr '\\0' a"], tmp, safeEnv(), { maxOutputBytes: 100, requireCompleteOutput: true }),
    ).rejects.toThrow(/truncated/u);
    // Without the flag, or when only stderr is huge, a successful command does not throw.
    await runChecked(["sh", "-c", "head -c 5000 /dev/zero | tr '\\0' a"], tmp, safeEnv(), { maxOutputBytes: 100 });
    await runChecked(["sh", "-c", "head -c 5000 /dev/zero | tr '\\0' a >&2"], tmp, safeEnv(), {
      maxOutputBytes: 100,
      requireCompleteOutput: true,
    });
    expect(await runChecked(["echo", "ok"], tmp, safeEnv(), { maxOutputBytes: 100 })).toBe("ok\n");
  });

  test("a successful command with huge stderr does not throw by default", async () => {
    const out = await runChecked(["sh", "-c", "echo ok; head -c 3000000 /dev/zero | tr '\\0' e >&2"], tmp);
    expect(out).toBe("ok\n");
  });

  test("destroy refuses an assume-unchanged edit past the default 1 MiB cap of ls-files output", async () => {
    const f = fresh();
    const ws = await create(f);
    // 6000 files x ~230-byte names > 1 MiB of `ls-files -v -z`. Written in one script, added in one command.
    const dir = join(ws.path, "d");
    const script = `mkdir -p "$1"; cd "$1"; i=0; pad=$(printf 'x%.0s' $(seq 1 200)); while [ $i -lt 6000 ]; do : > "f$i-$pad"; i=$((i+1)); done; : > zzz-last.txt`;
    await runChecked(["sh", "-c", script, "sh", dir], ws.path);
    await git(ws.path, "add", "-A");
    await git(ws.path, "commit", "-q", "-m", "many");
    const listing = await run(["git", "ls-files", "-v", "-z"], ws.path, safeEnv());
    expect(listing.truncated).toBe(true);
    await git(ws.path, "update-index", "--assume-unchanged", "d/zzz-last.txt");
    await writeFile(join(dir, "zzz-last.txt"), "precious\n");
    await expect(f.driver.destroy(ws)).rejects.toThrow(/assume-unchanged|skip-worktree/u);
    expect(existsSync(join(dir, "zzz-last.txt"))).toBe(true);
  }, 15000);
});
