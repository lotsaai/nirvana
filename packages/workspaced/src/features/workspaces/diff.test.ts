import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brand, git, isolateHome, makeUpstream, noGit, noJj, type Upstream } from "../../../test/helpers.ts";
import { applyDiff, createWorkspace, ensureMirror, fetchMirror, findPublished, workspaceDiff } from "./index.ts";

setDefaultTimeout(60_000);
let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
beforeAll(async () => {
  if (noGit) return;
  home = await isolateHome();
  // Settings of a user that change how a diff looks, and how one is applied.
  await git(home.dir, "config", "--global", "diff.noprefix", "true");
  await git(home.dir, "config", "--global", "diff.renames", "copies");
  await git(home.dir, "config", "--global", "apply.whitespace", "fix");
  await git(home.dir, "config", "--global", "user.name", "worker");
  await git(home.dir, "config", "--global", "user.email", "worker@example.invalid");
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

for (const [prefer, skip] of [
  ["jj", noJj],
  ["worktree", noGit],
] as const) {
  describe.skipIf(!!skip)(`workspaceDiff (${prefer} driver)`, () => {
    test("restores new, removed, moved, binary and executable files in another workspace, and leaves the index alone", async () => {
      const settings = { worktreesDir: join(home.dir, prefer, "worktrees"), prefer };
      const mirror = await ensureMirror(join(home.dir, prefer, "checkouts"), up.bare);
      await fetchMirror(mirror);
      const make = async (id: string) => {
        const dir = join(home.dir, prefer, id);
        mkdirSync(dir, { recursive: true });
        const { workspace } = await createWorkspace(settings, { executionId: brand(id), mirror, baseRef: up.c2 });
        return { ws: workspace, dir, at: (name: string) => join(workspace.path, name) };
      };
      const from = await make("from");
      expect((await workspaceDiff(from.ws, from.dir)).byteLength).toBe(0);
      const binary = Buffer.from([0, 255, 1, 128]);
      const latin1 = Buffer.from("caf\xe9 \n", "latin1"); // not UTF-8, and with a space at the end of a line
      writeFileSync(from.at("moved.txt"), readFileSync(from.at("a.txt")));
      rmSync(from.at("a.txt"));
      writeFileSync(from.at("binary.dat"), binary);
      writeFileSync(from.at("latin1.txt"), latin1);
      writeFileSync(from.at("committed.txt"), "by the agent\n");
      await git(from.ws.path, "add", "committed.txt");
      await git(from.ws.path, "commit", "-q", "-m", "an agent that commits");
      chmodSync(from.at(".gitignore"), 0o755);
      writeFileSync(from.at(".env"), "SECRET");
      const status = await git(from.ws.path, "status", "--porcelain");
      const diff = await workspaceDiff(from.ws, from.dir);
      expect(await git(from.ws.path, "status", "--porcelain")).toBe(status);

      const to = await make("to");
      await applyDiff(to.ws, diff, to.dir);
      expect(() => statSync(to.at("a.txt"))).toThrow();
      expect(() => statSync(to.at(".env"))).toThrow(); // ignored files are not part of the work
      expect(readFileSync(to.at("moved.txt"), "utf8")).toBe("2\n");
      expect(readFileSync(to.at("binary.dat"))).toEqual(binary);
      expect(readFileSync(to.at("latin1.txt"))).toEqual(latin1);
      expect(readFileSync(to.at("committed.txt"), "utf8")).toBe("by the agent\n");
      expect(statSync(to.at(".gitignore")).mode & 0o111).not.toBe(0);
      expect(await workspaceDiff(to.ws, to.dir)).toEqual(diff);
    });
  });
}

test.skipIf(!!noGit)("a pushed commit is found by its trailer, below other commits, and a mention is not a trailer", async () => {
  const tree = await git(up.bare, "rev-parse", "main^{tree}");
  const id = brand<Parameters<typeof findPublished>[2]>("01a3185c-5003-76fe-95f4-53424455ddfe");
  const add = async (parent: string, message: string) =>
    brand<Parameters<typeof findPublished>[1]>(await git(up.bare, "commit-tree", tree, "-p", parent, "-m", message));
  const mention = await add("main", `see Nirvana-Execution: ${id}\n\nand more text`);
  expect(await findPublished(up.bare, mention, id)).toBeNull();
  const work = await add(mention, `work\n\nNirvana-Execution: ${id}`);
  const top = await add(work, "on top");
  expect(await findPublished(up.bare, top, id)).toBe(work);
  expect(await findPublished(up.bare, top, brand("01a3185c-5003-76fe-95f4-000000000000"))).toBeNull();
});
