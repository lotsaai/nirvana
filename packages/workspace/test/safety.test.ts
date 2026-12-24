import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createJjDriver,
  createWorktreeDriver,
  jjUnsupportedReason,
  probeTools,
  type Workspace,
  type WorkspaceDriver,
} from "../src/index.ts";
import { brand, git, gitRun, isolateHome, makeRepos } from "./helpers.ts";

/**
 * Destroy safety contract: every driver must refuse to drop work. Each driver is exercised against the same
 * bare mirror, so the cases are driver-independent (raw git in the workspace is something agents do under both).
 */
type Seam = { afterBranchCheck?: (ws: Workspace) => Promise<void> };
const drivers: Array<{ name: string; make: (root: string, seam?: Seam) => WorkspaceDriver }> = [
  { name: "worktree", make: (root, seam) => createWorktreeDriver({ root, ...seam }) },
];
if (!jjUnsupportedReason(await probeTools())) {
  drivers.push({ name: "jj", make: (root, seam) => createJjDriver({ root, ...seam }) });
} else {
  console.warn("jj driver contract tests skipped: jj/git missing or too old");
}

let home: Awaited<ReturnType<typeof isolateHome>>;
let mirror: string;
let counter = 0;

beforeAll(async () => {
  home = await isolateHome();
  ({ mirror } = await makeRepos(home.dir));
});
afterAll(async () => home.restore());

for (const d of drivers) {
  describe(`${d.name}: destroy safety`, () => {
    async function fresh(): Promise<{ driver: WorkspaceDriver; ws: Workspace; id: string }> {
      const id = `s${++counter}`;
      const driver = d.make(join(home.dir, "ws", d.name, id));
      const ws = await driver.create({ executionId: brand(id), repoPath: mirror, baseRef: "main" });
      return { driver, ws, id };
    }

    test("triage 1: refuses while a rebase is in progress, even with a clean tree (autostash would be lost)", async () => {
      const { driver, ws } = await fresh();
      await writeFile(join(ws.path, "a.txt"), "a\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "a");
      await writeFile(join(ws.path, "README.md"), "dirty tracked edit\n"); // becomes the autostash
      const r = await gitRun(ws.path, "-c", "sequence.editor=sed -i s/^pick/edit/", "rebase", "-i", "--autostash", "HEAD~1");
      expect(r.code).toBe(0);
      expect(await git(ws.path, "status", "--porcelain")).toBe(""); // stopped at `edit`, tree clean, edit stashed
      const gitDir = await git(ws.path, "rev-parse", "--absolute-git-dir");
      expect(existsSync(join(gitDir, "rebase-merge", "autostash"))).toBe(true);
      await expect(driver.destroy(ws)).rejects.toThrow(/rebase in progress/u);
      expect(existsSync(join(gitDir, "rebase-merge", "autostash"))).toBe(true);
      expect(existsSync(ws.path)).toBe(true);
      await git(ws.path, "rebase", "--abort"); // restores the autostash: the edit is back in the tree
      expect(await git(ws.path, "status", "--porcelain")).toBe("M README.md"); // (helper trims the leading space)
      await git(ws.path, "checkout", "--", "README.md");
      await driver.destroy(ws);
      expect(existsSync(ws.path)).toBe(false);
    });

    test("triage 1: refuses during a merge or cherry-pick whose tree matches HEAD", async () => {
      const { driver, ws, id } = await fresh();
      const side = `side-${id}`;
      // A side commit that is not an ancestor of HEAD.
      await git(ws.path, "checkout", "-q", "-b", side);
      await writeFile(join(ws.path, "side.txt"), "s\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "side");
      await git(ws.path, "checkout", "-q", ws.branch);
      await writeFile(join(ws.path, "main.txt"), "m\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "mainline");

      // merge -s ours --no-commit: MERGE_HEAD set, tree identical to HEAD.
      await git(ws.path, "merge", "-q", "-s", "ours", "--no-commit", "--no-ff", side);
      expect(await git(ws.path, "status", "--porcelain")).toBe("");
      await expect(driver.destroy(ws)).rejects.toThrow(/merge in progress/u);
      await git(ws.path, "merge", "--abort");

      // cherry-pick that conflicts, resolved by taking HEAD's tree: CHERRY_PICK_HEAD stays, status is clean.
      await writeFile(join(ws.path, "side.txt"), "different\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "conflicting side.txt");
      const pick = await gitRun(ws.path, "cherry-pick", side);
      expect(pick.code).not.toBe(0);
      await git(ws.path, "checkout", "HEAD", "--", ".");
      await git(ws.path, "clean", "-fdq");
      expect(await git(ws.path, "status", "--porcelain")).toBe("");
      await expect(driver.destroy(ws)).rejects.toThrow(/cherry-pick in progress/u);
      expect(existsSync(ws.path)).toBe(true);
      await git(ws.path, "cherry-pick", "--abort");
      await driver.destroy(ws);
      expect(existsSync(ws.path)).toBe(false);
    });

    test("triage 2: refuses when a commit is only reachable from the HEAD reflog", async () => {
      const { driver, ws } = await fresh();
      await git(ws.path, "checkout", "-q", "--detach");
      await writeFile(join(ws.path, "lost.txt"), "work\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "detached work");
      const lost = await git(ws.path, "rev-parse", "HEAD");
      await git(ws.path, "checkout", "-q", ws.branch); // moves away: HEAD is clean and on the branch
      expect(await git(ws.path, "status", "--porcelain")).toBe("");
      await expect(driver.destroy(ws)).rejects.toThrow(/HEAD reflog[\s\S]*not reachable from any branch/u);
      expect(existsSync(ws.path)).toBe(true);
      // Putting the commit on a branch makes destroy safe.
      await git(ws.path, "branch", "rescue", lost);
      await driver.destroy(ws);
      expect(existsSync(ws.path)).toBe(false);
      expect(await git(mirror, "rev-parse", "refs/heads/rescue")).toBe(lost);
      await git(mirror, "branch", "-D", "rescue");
    });

    test("triage 3: deleteBranch refuses when the branch tip is not reachable from another ref", async () => {
      const { driver, ws } = await fresh();
      await writeFile(join(ws.path, "done.txt"), "ok\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "work");
      const tip = await git(ws.path, "rev-parse", "HEAD");
      await expect(driver.destroy(ws, { deleteBranch: true })).rejects.toThrow(
        /refusing to delete nirvana-execution-[\s\S]*not reachable from any other/u,
      );
      expect(existsSync(ws.path)).toBe(true); // refused before removing anything
      expect(await git(mirror, "rev-parse", ws.branch)).toBe(tip);
      // Once another ref holds the tip, the branch may go.
      await git(mirror, "update-ref", "refs/heads/keeper", tip);
      await driver.destroy(ws, { deleteBranch: true });
      expect(existsSync(ws.path)).toBe(false);
      expect((await gitRun(mirror, "rev-parse", "--verify", "--quiet", `refs/heads/${ws.branch}`)).code).toBe(1);
      expect(await git(mirror, "rev-parse", "refs/heads/keeper")).toBe(tip);
      await git(mirror, "update-ref", "-d", "refs/heads/keeper");
    });

    for (const spelling of ["same path", "symlinked path"] as const)
      test(`fix B: two concurrent deleteBranch destroys that are each other's only keeper cannot both delete (${spelling})`, async () => {
        // Gate: the first destroy to pass its keeper check waits until a second one passes too (the race), or 300ms.
        let arrivals = 0;
        let release!: () => void;
        const second = new Promise<void>((r) => (release = r));
        const seam: Seam = {
          afterBranchCheck: async () => {
            if (++arrivals >= 2) release();
            else await Promise.race([second, Bun.sleep(300)]);
          },
        };
        const idA = `s${++counter}`;
        const idB = `s${++counter}`;
        const root = join(home.dir, "ws", d.name, `race${idA}`);
        const driver = d.make(root, seam);
        const wsA = await driver.create({ executionId: brand(idA), repoPath: mirror, baseRef: "main" });
        let repoB = mirror;
        if (spelling === "symlinked path") {
          repoB = join(home.dir, `mirror-link-${idB}.git`);
          await symlink(mirror, repoB); // the same repository, spelled differently: it must still share one lock
        }
        const wsB = await driver.create({ executionId: brand(idB), repoPath: repoB, baseRef: "main" });
        await writeFile(join(wsA.path, "w.txt"), "work\n");
        await git(wsA.path, "add", ".");
        await git(wsA.path, "commit", "-q", "-m", "work");
        const work = await git(wsA.path, "rev-parse", "HEAD");
        await driver.destroy(wsB); // B's branch stays; point it at the same commit: each branch is the other's only keeper
        await git(mirror, "update-ref", wsB.branch.replace(/^/u, "refs/heads/"), work);
        const results = await Promise.allSettled([
          driver.destroy(wsA, { deleteBranch: true }),
          driver.destroy(wsB, { deleteBranch: true }),
        ]);
        expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThanOrEqual(1);
        const holders = await git(mirror, "for-each-ref", "--contains", work, "--format=%(refname)", "refs/heads");
        expect(holders).not.toBe("");
        // Clean up so later tests start from a clean mirror.
        await git(mirror, "update-ref", "-d", `refs/heads/${wsA.branch}`).catch(() => {});
      });

    test("triage 3: with discardChanges the caller opted in, so deleteBranch goes ahead", async () => {
      const { driver, ws } = await fresh();
      await writeFile(join(ws.path, "done.txt"), "ok\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "work");
      await driver.destroy(ws, { deleteBranch: true, discardChanges: true });
      expect(existsSync(ws.path)).toBe(false);
      expect((await gitRun(mirror, "rev-parse", "--verify", "--quiet", `refs/heads/${ws.branch}`)).code).toBe(1);
    });
  });
}
