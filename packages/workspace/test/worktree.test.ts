import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, runChecked } from "../src/index.ts";

let tmp: string;
let repo: string;

async function git(cwd: string, ...args: string[]) {
  return (await runChecked(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd)).trim();
}

beforeAll(async () => {
  tmp = await mkdtemp(join(tmpdir(), "nirvana-ws-"));
  repo = join(tmp, "repo");
  await runChecked(["git", "init", "-q", "-b", "main", repo], tmp);
  await writeFile(join(repo, "README.md"), "hi\n");
  await git(repo, "add", ".");
  await git(repo, "commit", "-q", "-m", "init");
});

afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("worktree driver", () => {
  test("create checks out agent/<taskId> from baseRef", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    const ws = await driver.create({ taskId: "t1", repoPath: repo, baseRef: "main" });
    expect(ws.branch).toBe("agent/t1");
    expect(ws.path).toBe(join(tmp, "ws", "t1"));
    expect(ws.baseSha).toBe(await git(repo, "rev-parse", "main"));
    expect(existsSync(join(ws.path, "README.md"))).toBe(true);
    expect(await git(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("agent/t1");

    const r = await driver.exec(ws, ["git", "status", "--porcelain"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("");
    // The workspace is plain data.
    expect(JSON.parse(JSON.stringify(ws))).toEqual(ws);
  });

  test("create refuses to reuse an existing task", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    await expect(driver.create({ taskId: "t1", repoPath: repo, baseRef: "main" })).rejects.toThrow();
  });

  test("rejects unsafe task ids", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    for (const bad of ["../x", "a/b", "", "-x", "a b", "x.lock"]) {
      await expect(driver.create({ taskId: bad, repoPath: repo, baseRef: "main" })).rejects.toThrow(/invalid task id/);
    }
  });

  test("rejects an unknown base ref", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    await expect(driver.create({ taskId: "t2", repoPath: repo, baseRef: "nope" })).rejects.toThrow();
    expect(existsSync(join(tmp, "ws", "t2"))).toBe(false);
  });

  test("destroy removes the worktree, keeps the branch unless asked", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    const ws = await driver.create({ taskId: "t3", repoPath: repo, baseRef: "main" });
    await writeFile(join(ws.path, "dirty.txt"), "uncommitted\n");
    await driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(await git(repo, "branch", "--list", "agent/t3")).toContain("agent/t3");

    const ws2 = await driver.create({ taskId: "t4", repoPath: repo, baseRef: "main" });
    await driver.destroy(ws2, { deleteBranch: true });
    expect(await git(repo, "branch", "--list", "agent/t4")).toBe("");
    // Idempotent.
    await driver.destroy(ws2, { deleteBranch: true });
  });
  test("destroy refuses to drop uncommitted work unless discardChanges is set", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    const ws = await driver.create({ taskId: "t5", repoPath: repo, baseRef: "main" });
    await writeFile(join(ws.path, "scratch.txt"), "unsaved\n");
    await expect(driver.destroy(ws)).rejects.toThrow(/uncommitted changes/);
    expect(existsSync(join(ws.path, "scratch.txt"))).toBe(true);
    await driver.destroy(ws, { discardChanges: true, deleteBranch: true });
    expect(existsSync(ws.path)).toBe(false);
  });

  test("exec does not leak the worker's environment", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    const ws = await driver.create({ taskId: "t6", repoPath: repo, baseRef: "main" });
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await driver.exec(ws, ["env"], { EXTRA_VAR: "ok" });
      expect(r.code).toBe(0);
      expect(r.stdout).not.toContain("NIRVANA_TEST_SECRET");
      expect(r.stdout).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
      expect(r.stdout).toContain("EXTRA_VAR=ok");
      expect(r.stdout).toContain("PATH=");
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
      await driver.destroy(ws, { deleteBranch: true });
    }
  });

  test("a base ref that looks like an option is rejected, not interpreted", async () => {
    const driver = createWorktreeDriver({ root: join(tmp, "ws") });
    await expect(driver.create({ taskId: "t7", repoPath: repo, baseRef: "--output=/tmp/x" })).rejects.toThrow();
    expect(existsSync(join(tmp, "ws", "t7"))).toBe(false);
  });
});
