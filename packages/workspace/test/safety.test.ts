import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createWorkspaceDriver, jjUnsupportedReason, probeTools } from "../src/index.ts";
import { brand, git, gitRun, isolateHome, makeRepos } from "./helpers.ts";

const unsupported = jjUnsupportedReason(await probeTools());
let home: Awaited<ReturnType<typeof isolateHome>>;
let mirror: string;

beforeAll(async () => {
  home = await isolateHome();
  ({ mirror } = await makeRepos(home.dir));
});
afterAll(async () => home.restore());

for (const prefer of ["worktree", "jj"] as const) {
  describe.skipIf(prefer === "jj" && !!unsupported)(`${prefer}: discard`, () => {
    test("discards unpushed commits, detached work and dirty files without affecting the base", async () => {
      const driver = createWorkspaceDriver({ root: join(home.dir, prefer), prefer });
      const ws = await driver.create({ executionId: brand(`discard-${prefer}`), repoPath: mirror, baseRef: "main" });
      const readme = await Bun.file(join(ws.path, "README.md")).text();
      await writeFile(join(ws.path, "done.txt"), "unpublished\n");
      await git(ws.path, "add", ".");
      await git(ws.path, "commit", "-q", "-m", "private");
      await git(ws.path, "checkout", "-q", "--detach");
      await git(ws.path, "commit", "--allow-empty", "-qm", "detached");
      await git(ws.path, "checkout", "-q", ws.branch);
      await writeFile(join(ws.path, "README.md"), "unsaved\n");
      await writeFile(join(ws.path, "build.ignored"), "output\n");
      await writeFile(join(ws.path, "scratch"), "untracked\n");
      await driver.destroy(ws);
      expect(existsSync(ws.path)).toBe(false);
      expect((await gitRun(mirror, "rev-parse", "--verify", "--quiet", `refs/heads/${ws.branch}`)).code).toBe(1);
      expect(await git(mirror, "rev-parse", "main")).toBe(ws.baseSha);
      await driver.destroy(ws);
      const next = await driver.create({ executionId: ws.executionId, repoPath: mirror, baseRef: "main" });
      expect(await Bun.file(join(next.path, "README.md")).text()).toBe(readme);
      await driver.destroy(next);
    }, 20_000);
  });
}
