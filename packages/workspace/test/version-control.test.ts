import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createVersionControl, createWorkspaceDriver, jjUnsupportedReason, probeTools, restoreWork, withRepoLock } from "../src/index.ts";
import { brand, git, isolateHome, jj, makeRepos } from "./helpers.ts";

setDefaultTimeout(60_000);
const noJj = jjUnsupportedReason(await probeTools());
if (noJj) console.warn(`version control tests with jj skipped: ${noJj}`);

let home: Awaited<ReturnType<typeof isolateHome>>;
let mirror: string;
beforeAll(async () => {
  home = await isolateHome();
  await git(home.dir, "config", "--global", "user.name", "worker");
  await git(home.dir, "config", "--global", "user.email", "worker@example.invalid");
  // Reproduce Git for Windows' default checkout conversion on every platform.
  await git(home.dir, "config", "--global", "core.autocrlf", "true");
  ({ mirror } = await makeRepos(home.dir));
});
afterAll(() => home.restore());

for (const prefer of ["jj", "worktree"] as const) {
  describe.skipIf(prefer === "jj" && !!noJj)(`version control (${prefer} driver)`, () => {
    const driver = () => createWorkspaceDriver({ root: join(home.dir, prefer), prefer });
    async function setup(id: string, baseRef = "main") {
      const ws = await driver().create({ executionId: brand(`${prefer}-${id}`), repoPath: mirror, baseRef });
      return { ws, vc: createVersionControl(ws), at: (name: string) => join(ws.path, name) };
    }
    /** A commit on a branch of the mirror, as another worker's push that the daemon has fetched. */
    async function pushed(name: string, change: (dir: string) => void): Promise<string> {
      const dir = join(home.dir, `${prefer}-${name}-other`);
      await git(home.dir, "clone", "-q", mirror, dir);
      change(dir);
      await git(dir, "add", "--all");
      await git(dir, "commit", "-q", "-m", `other ${name}`);
      await git(dir, "push", "-q", "origin", `HEAD:refs/heads/${prefer}-${name}`);
      return git(dir, "rev-parse", "HEAD");
    }
    const show = (ws: { path: string }, name: string) => git(ws.path, "show", `HEAD:${name}`);

    async function markExecutable(ws: { path: string }, name: string) {
      if (process.platform !== "win32") chmodSync(join(ws.path, name), 0o755);
      else if (prefer === "jj") await jj(ws.path, "file", "chmod", "x", name);
      else await git(ws.path, "add", "--chmod=+x", "--", name);
    }

    test("commits everything: new, large, executable and deleted files, and ignored ones that git tracks", async () => {
      const { ws, vc, at } = await setup("commit");
      writeFileSync(at("new file.txt"), "new\n");
      writeFileSync(at("large.bin"), Buffer.alloc(3_000_000, 1));
      writeFileSync(at("tracked.ignored"), "kept\n");
      await git(ws.path, "add", "--force", "tracked.ignored");
      writeFileSync(at("local.ignored"), "secret\n");
      rmSync(at("README.md"));
      await markExecutable(ws, ".gitignore");
      expect(await vc.status()).toContain("large.bin");
      expect(await vc.commit("work\n\nNirvana-Execution: x")).toStartWith("Committed: ");
      expect(await git(ws.path, "status", "--porcelain", "--", ".", ":(exclude).jj")).toBe("");
      expect((await git(ws.path, "ls-tree", "-r", "--name-only", "HEAD")).split("\n").sort()).toEqual(
        [".gitignore", "large.bin", "new file.txt", "tracked.ignored"].sort(),
      );
      expect(await git(ws.path, "ls-tree", "HEAD", ".gitignore")).toStartWith("100755");
      expect(await git(ws.path, "log", "-1", "--format=%(trailers:only)")).toBe("Nirvana-Execution: x");
      expect(await vc.diff(ws.baseSha, "README.md")).toContain("deleted file");
      expect(await vc.log()).toContain("work");
      await expect(vc.commit("again")).rejects.toThrow();
      await driver().checkpoint(ws);
      expect(await git(mirror, "rev-parse", ws.branch)).toBe(await git(ws.path, "rev-parse", "HEAD"));
    });

    test("merges a commit without a conflict, once, and keeps the files of both sides", async () => {
      const { ws, vc, at } = await setup("clean");
      const other = await pushed("clean", (dir) => writeFileSync(join(dir, "theirs.txt"), "theirs\n"));
      writeFileSync(at("ours.txt"), "ours\n");
      await expect(vc.merge(other, "merge")).rejects.toThrow(/ours\.txt/u);
      await vc.commit("work");
      expect(await vc.merge(other, "merge\n\nNirvana-Execution: x")).toStartWith("Merged: ");
      expect(await show(ws, "theirs.txt")).toBe("theirs");
      expect(await show(ws, "ours.txt")).toBe("ours");
      expect(await git(ws.path, "log", "-1", "--format=%(trailers:only)")).toBe("Nirvana-Execution: x");
      expect(await vc.merge(other, "merge")).toBe("Already merged.");
      const merged = await git(ws.path, "rev-parse", "HEAD");
      await driver().checkpoint(ws);
      expect(await git(mirror, "rev-parse", ws.branch)).toBe(merged);
      expect(await git(ws.path, "rev-parse", "HEAD")).toBe(merged);
    });

    test("a workspace without commits of its own only moves forward", async () => {
      const { ws, vc } = await setup("forward");
      const other = await pushed("forward", (dir) => writeFileSync(join(dir, "theirs.txt"), "theirs\n"));
      await vc.merge(other, "merge");
      expect(await git(ws.path, "rev-parse", "HEAD")).toBe(other);
    });

    test("conflicts are named, resolved one by one, and only then committed", async () => {
      const { ws, vc, at } = await setup("conflict");
      const other = await pushed("conflict", (dir) => {
        writeFileSync(join(dir, "README.md"), "theirs\n");
        rmSync(join(dir, ".gitignore"));
      });
      writeFileSync(at("README.md"), "ours\n");
      await markExecutable(ws, "README.md");
      writeFileSync(at(".gitignore"), "ours\n");
      await vc.commit("work");
      const conflicts = await vc.merge(other, "merge");
      expect(conflicts).toContain("README.md");
      expect(conflicts).toContain(".gitignore");
      expect(await vc.status()).toContain("have a conflict");
      expect(readFileSync(at("README.md"), "utf8")).toContain("<<<<<<<");
      await expect(vc.commit("too early")).rejects.toThrow(/README\.md/u);
      await expect(vc.resolve("large.bin", "x")).rejects.toThrow(/no conflict/u);
      await expect(vc.resolve("README.md", null)).rejects.toThrow(/neither side/u);
      expect(existsSync(at("README.md"))).toBe(true);
      expect(await vc.resolve("README.md", "both\n")).toContain(".gitignore");
      expect(await vc.resolve(".gitignore", null)).toContain("No conflict is left");
      await vc.commit("merged\n\nNirvana-Execution: x");
      expect(await show(ws, "README.md")).toBe("both");
      expect(await git(ws.path, "ls-tree", "HEAD", "README.md")).toStartWith("100755");
      expect(await git(ws.path, "ls-tree", "--name-only", "HEAD")).toBe("README.md");
      await git(ws.path, "merge-base", "--is-ancestor", other, "HEAD");
      expect(await git(ws.path, "status", "--porcelain", "--", ".", ":(exclude).jj")).toBe("");
    });

    test("a file that the other side adds to a directory that this side has renamed is not moved", async () => {
      const base = await pushed("directory", (dir) => {
        for (const n of [1, 2, 3]) void Bun.write(join(dir, "old", `${n}.txt`), `${n}\n`.repeat(20));
        writeFileSync(join(dir, "seed.txt"), "seed\n");
      });
      const { ws, vc, at } = await setup("renamed", base);
      const other = join(home.dir, `${prefer}-directory-other`);
      writeFileSync(join(other, "old", "4.txt"), "four\n");
      await git(other, "add", "--all");
      await git(other, "commit", "-q", "-m", "four");
      await git(other, "push", "-q", "origin", `HEAD:refs/heads/${prefer}-directory`);
      await git(ws.path, "mv", "old", "renamed");
      expect(existsSync(at("renamed"))).toBe(true);
      await vc.commit("rename");
      await vc.merge(await git(other, "rev-parse", "HEAD"), "merge");
      expect(await show(ws, "old/4.txt")).toBe("four");
    });

    test("a file that the work has deleted stays deleted when the other side has changed it", async () => {
      const { ws, vc, at } = await setup("deletion");
      const other = await pushed("deletion", (dir) => writeFileSync(join(dir, "README.md"), "theirs\n"));
      rmSync(at("README.md"));
      await vc.commit("work");
      expect(await vc.merge(other, "merge")).toContain("README.md");
      await expect(vc.resolve("README.md", "theirs\n")).rejects.toThrow(/accept its deletion/u);
      await vc.resolve("README.md", null);
      await vc.commit("merged");
      expect(await git(ws.path, "ls-tree", "--name-only", "HEAD")).toBe(".gitignore");
    });

    test("a conflict in an unusually named file names that file only", async () => {
      const name = process.platform === "win32" ? "one☃[two].txt" : "one\ntwo.txt";
      const base = await pushed("newline", (dir) => {
        writeFileSync(join(dir, name), "base\n");
        writeFileSync(join(dir, "two.txt"), "base\n");
      });
      const { ws, vc, at } = await setup("newline", base);
      const dir = join(home.dir, `${prefer}-newline-other`);
      writeFileSync(join(dir, name), "theirs\n");
      await git(dir, "commit", "-q", "-a", "-m", "theirs");
      await git(dir, "push", "-q", "origin", `HEAD:refs/heads/${prefer}-newline`);
      writeFileSync(at(name), "ours\n");
      await vc.commit("work");
      await vc.merge(await git(dir, "rev-parse", "HEAD"), "merge");
      await expect(vc.resolve("two.txt", "x")).rejects.toThrow(/no conflict/u);
      expect(await vc.resolve(name, "both\n")).toContain("No conflict is left");
      await vc.commit("merged");
      expect(await show(ws, name)).toBe("both");
    });

    test("work is restored as it was before its commits and an open merge, and can be published again", async () => {
      const { ws, vc, at } = await setup("restore");
      const other = await pushed("restore", (dir) => {
        writeFileSync(join(dir, "README.md"), "theirs\n");
        writeFileSync(join(dir, "theirs.txt"), "theirs\n");
      });
      writeFileSync(at("new.txt"), "new\n");
      writeFileSync(at("large.bin"), Buffer.alloc(3_000_000, 1));
      writeFileSync(at("README.md"), "ours\n");
      // On Unix, the filesystem also carries a working-copy mode change.
      if (process.platform !== "win32") chmodSync(at("README.md"), 0o755);
      rmSync(at(".gitignore"));
      await vc.commit("no trailer");
      const tree = await git(ws.path, "rev-parse", "HEAD^{tree}");
      expect(await vc.merge(other, "merge")).toContain("README.md");
      writeFileSync(at("dropped.bin"), Buffer.alloc(3_000_000, 2));
      await restoreWork(ws, tree);
      expect(await git(ws.path, "rev-parse", "HEAD")).toBe(ws.baseSha);
      expect(await git(mirror, "rev-parse", ws.branch)).toBe(ws.baseSha);
      expect(existsSync(at("theirs.txt"))).toBe(false);
      expect(existsSync(at("dropped.bin"))).toBe(false);
      await vc.commit("work\n\nNirvana-Execution: x");
      expect(await git(ws.path, "rev-parse", "HEAD^{tree}")).toBe(tree);
      expect(await git(ws.path, "rev-parse", "HEAD^")).toBe(ws.baseSha);
      await driver().checkpoint(ws);
      expect(await git(mirror, "rev-parse", ws.branch)).toBe(await git(ws.path, "rev-parse", "HEAD"));
    });

    if (prefer === "jj") {
      test.each(["text eol=crlf", "text"])("jj restore preserves snapshot bytes with %s attributes", async (attributes) => {
        const { ws, vc, at } = await setup(`restore-${attributes === "text" ? "default-eol" : "explicit-eol"}`);
        await git(mirror, "config", "core.autocrlf", "input");
        await git(mirror, "config", "core.eol", "crlf");
        try {
          const contents = "one\ntwo\n";
          writeFileSync(at(".gitattributes"), `*.txt ${attributes}\n`);
          writeFileSync(at("script.txt"), contents);
          writeFileSync(at("data.ignored"), "snapshot");
          await git(ws.path, "add", "--force", ".gitattributes", "script.txt", "data.ignored");
          await git(ws.path, "update-index", "--chmod=+x", "script.txt");
          const tree = await git(ws.path, "write-tree");
          writeFileSync(at("script.txt"), "discard this edit\n");
          writeFileSync(at("data.ignored"), "discard this too");
          writeFileSync(at("unrelated.ignored"), "keep this");

          await restoreWork(ws, tree);

          expect(readFileSync(at("script.txt"), "utf8")).toBe(contents);
          expect(readFileSync(at("data.ignored"), "utf8")).toBe("snapshot");
          expect(readFileSync(at("unrelated.ignored"), "utf8")).toBe("keep this");
          expect(await git(mirror, "for-each-ref", "refs/remotes/nirvana-restore-*/*", "refs/heads/snapshot")).toBe("");
          await vc.commit("restored");
          expect(await git(ws.path, "rev-parse", "HEAD^{tree}")).toBe(tree);
        } finally {
          await git(mirror, "config", "--unset", "core.autocrlf");
          await git(mirror, "config", "--unset", "core.eol");
        }
      });

      test("jj restore refuses to overwrite workspace metadata and releases its import ref", async () => {
        const { ws, at } = await setup("restore-metadata");
        const blob = await git(ws.path, "rev-parse", "HEAD:README.md");
        await git(ws.path, "update-index", "--add", "--cacheinfo", `100644,${blob},.jj`);
        const tree = await git(ws.path, "write-tree");
        await git(ws.path, "reset", "--quiet", "--mixed", ws.baseSha);
        const metadata = readFileSync(at(".jj/repo"), "utf8");

        await expect(restoreWork(ws, tree)).rejects.toThrow(/reserved .*\.jj/iu);
        expect(readFileSync(at(".jj/repo"), "utf8")).toBe(metadata);
        expect(await git(mirror, "for-each-ref", "refs/remotes/nirvana-restore-*/*", "refs/heads/snapshot")).toBe("");
      });
    }

    test("a workspace that is discarded does not wait for a fetch that stalls", async () => {
      const { ws } = await setup("stalled");
      await withRepoLock(mirror, () => driver().destroy(ws));
      expect(existsSync(ws.path)).toBe(false);
    });

    test("only a commit id names a commit", async () => {
      const { vc } = await setup("names");
      for (const name of ["main", "--output=x", "HEAD~1"]) {
        await expect(vc.merge(name, "m")).rejects.toThrow(/not a commit id/u);
        await expect(vc.diff(name)).rejects.toThrow(/not a commit id/u);
      }
    });

    test("a commit that no branch or tag reaches can be the base", async () => {
      const commit = await git(mirror, "commit-tree", "main^{tree}", "-p", "main", "-m", `loose ${prefer}`);
      const { ws } = await setup("loose", commit);
      expect(await git(ws.path, "rev-parse", "HEAD")).toBe(commit);
      expect(await git(ws.path, "symbolic-ref", "--short", "HEAD")).toBe(ws.branch);
    });
  });
}
