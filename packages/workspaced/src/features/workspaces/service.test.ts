import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reconstructWorkspace, type JjWorkspace, type Workspace, type ExecutionId } from "@nirvana/workspace";
import { brand, git, isolateHome, makeUpstream, noGit, noJj, refs, type Upstream } from "../../../test/helpers.ts";
import { checkpointWorkspace, createWorkspace, ensureMirror, fetchMirror, removeWorkspace, type CreateInput } from "./index.ts";
import { mirrorPath } from "./mirror.ts";

setDefaultTimeout(60_000);

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
let counter = 0;

beforeAll(async () => {
  if (noGit) return;
  home = await isolateHome();
  up = await makeUpstream(home.dir);
});
afterAll(async () => home?.restore());

type Prefer = "jj" | "worktree";
const suites: Array<[Prefer, string | undefined]> = [
  ["jj", noJj],
  ["worktree", noGit],
];

function fresh(prefer: Prefer) {
  const id = `${prefer[0]}${++counter}`;
  const dataDir = join(home.dir, "data", id);
  const dirs = { checkoutsDir: join(dataDir, "checkouts"), worktreesDir: join(dataDir, "worktrees") };
  const settings = { worktreesDir: dirs.worktreesDir, prefer };
  const manager = {
    create: async ({ repo, ...input }: Omit<CreateInput, "mirror"> & { repo: string }) => {
      const mirror = await ensureMirror(dirs.checkoutsDir, repo);
      await fetchMirror(mirror);
      return createWorkspace(settings, { ...input, mirror });
    },
    checkpoint: (ws: Workspace) => checkpointWorkspace(settings, ws),
    remove: (ws: Workspace) => removeWorkspace(settings, ws),
  };
  const wsRoot = dirs.worktreesDir;
  const input = (executionId = id, baseRef = "main", extra: { recover?: boolean } = {}) => ({
    executionId: brand<ExecutionId>(executionId),
    repo: up.bare,
    baseRef,
    ...extra,
  });
  return { id, dataDir, dirs, wsRoot, manager, input, mirror: mirrorPath(dirs.checkoutsDir, up.bare) };
}

const commit = async (ws: Workspace, file: string, text: string) => {
  await writeFile(join(ws.path, file), text);
  await git(ws.path, "add", file);
  await git(ws.path, "commit", "-q", "-m", `add ${file}`);
  return git(ws.path, "rev-parse", "HEAD");
};

for (const [prefer, skip] of suites) {
  describe.skipIf(!!skip)(`createWorkspace (${prefer} driver)`, () => {
    test("create: mirrors, fetches, pins the base commit and creates nirvana-execution-<execution-id> in the mirror", async () => {
      const f = fresh(prefer);
      const { workspace: ws, base } = await f.manager.create(f.input(f.id, "main"));
      expect(ws.driver).toBe(prefer);
      expect(ws.repoPath).toBe(f.mirror);
      expect(ws.path).toBe(join(f.wsRoot, f.id));
      expect(ws.branch).toBe(`nirvana-execution-${f.id}`);
      expect<string>(ws.baseSha).toBe(up.c2);
      expect(base).toEqual({ commit: brand(up.c2), ref: "refs/heads/main" });
      expect(await git(f.mirror, "rev-parse", `refs/heads/nirvana-execution-${f.id}`)).toBe(up.c2);
      expect(JSON.parse(JSON.stringify(ws))).toEqual(ws);
    });

    test("#13: the driver accepts the pinned commit id (an older commit, a peeled annotated tag, a raw id)", async () => {
      const f = fresh(prefer);
      for (const [i, [baseRef, want]] of (
        [
          ["light", up.c1],
          ["v2", up.c2],
          [up.c1, up.c1],
        ] as const
      ).entries()) {
        const { workspace } = await f.manager.create(f.input(`${f.id}-${i}`, baseRef));
        expect<string>(workspace.baseSha).toBe(want);
        expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(want);
      }
    });

    test("#13: an invalid base fails before anything is created", async () => {
      const f = fresh(prefer);
      for (const bad of ["main~1", "refs/pull/1/head", "nope"]) {
        await expect(f.manager.create(f.input(f.id, bad)), bad).rejects.toThrow();
        expect(existsSync(join(f.wsRoot, f.id))).toBe(false);
      }
      expect(await refs(f.mirror, "refs/heads/nirvana-execution-*")).toEqual([]);
    });

    test("a base moved upstream after the fetch cannot change the pinned base", async () => {
      const f = fresh(prefer);
      const name = `racy-${f.id}`;
      await git(up.seed, "branch", name, up.c1);
      await git(up.seed, "push", "-q", up.bare, name);
      const { workspace, base } = await f.manager.create(f.input(f.id, name));
      expect<string>(base.commit).toBe(up.c1);
      expect<string>(workspace.baseSha).toBe(up.c1);
      await git(up.seed, "push", "-q", "--force", up.bare, `${up.c2}:refs/heads/${name}`);
      expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(up.c1); // the workspace stays on what was pinned
    });

    test("#4 handle: reconstructing a handle from what the daemon knows equals the one create returned", async () => {
      const f = fresh(prefer);
      const { workspace: created } = await f.manager.create(f.input());
      const rebuilt = reconstructWorkspace({
        driver: prefer,
        root: f.wsRoot,
        executionId: brand(f.id),
        repoPath: f.mirror,
        baseSha: created.baseSha,
      });
      expect(rebuilt).toEqual(created);
      if (prefer === "jj") expect((rebuilt as JjWorkspace).hubPath).toBe((created as JjWorkspace).hubPath);
    });

    test("#4 case A: workspace fully created, handle never saved: plain create fails, recovering create succeeds", async () => {
      const f = fresh(prefer);
      const { workspace: first } = await f.manager.create(f.input());
      await expect(f.manager.create(f.input())).rejects.toThrow(/already exists/u);
      const { workspace: again } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(again).toEqual(first);
      expect(await git(again.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${again.branch}`);
    });

    test("#4 case B: only the directory exists (unregistered): plain create fails, recovering create succeeds", async () => {
      const f = fresh(prefer);
      await f.manager.create(f.input(`${f.id}-warm`)); // hub and mirror exist, as they would after earlier job executions
      const path = join(f.wsRoot, f.id);
      await mkdir(join(path, "half"), { recursive: true });
      await writeFile(join(path, "half", "junk"), "x");
      await expect(f.manager.create(f.input())).rejects.toThrow(/already exists/u);
      const { workspace } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(existsSync(join(workspace.path, "half"))).toBe(false);
      expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(up.c2);
    });

    test("#4 case D: registered but the directory is gone: plain create fails, recovering create succeeds", async () => {
      const f = fresh(prefer);
      const { workspace } = await f.manager.create(f.input());
      await rm(workspace.path, { recursive: true, force: true });
      await expect(f.manager.create(f.input())).rejects.toThrow(/already exists/u);
      const { workspace: again } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(again).toEqual(workspace);
      expect(existsSync(again.path)).toBe(true);
    });

    test("row 3: an interrupted `git worktree add` leaves a locked registration; recovery still succeeds", async () => {
      const f = fresh(prefer);
      await f.manager.create(f.input(`${f.id}-warm`)); // the mirror exists
      const path = join(f.wsRoot, f.id);
      // what git leaves when killed inside `worktree add`: a registration locked "initializing", and a partial directory
      await git(f.mirror, "worktree", "add", "--no-checkout", "-b", `nirvana-execution-${f.id}`, path, up.c2);
      await git(f.mirror, "worktree", "lock", "--reason", "initializing", path);
      await rm(path, { recursive: true, force: true });
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "partial"), "x");
      await expect(f.manager.create(f.input())).rejects.toThrow(/already exists/u);
      const { workspace } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(up.c2);
      expect(await git(f.mirror, "worktree", "list", "--porcelain")).not.toContain("locked");
    });

    test("#4: recovery with nothing to recover, and it leaves other job executions' workspaces and branches alone", async () => {
      const f = fresh(prefer);
      const { workspace: other } = await f.manager.create(f.input(`${f.id}-other`));
      const sha = await commit(other, "keep.txt", "keep\n");
      await f.manager.checkpoint(other);
      const { workspace } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(existsSync(workspace.path)).toBe(true);
      expect(existsSync(other.path)).toBe(true);
      expect(await git(f.mirror, "rev-parse", `refs/heads/${other.branch}`)).toBe(sha);
    });

    test("#4: a job execution id that is not a plain directory name never reaches the filesystem", async () => {
      const f = fresh(prefer);
      for (const bad of ["../x", "a/b", ".hidden", "a b", ""]) {
        await expect(f.manager.create(f.input(bad, "main", { recover: true })), bad).rejects.toThrow(/invalid job execution id/u);
      }
    });
  });

  describe.skipIf(!!skip)(`removeWorkspace (${prefer} driver)`, () => {
    test("deletes the workspace with unsaved and ignored files, and its branch; repeating it is safe", async () => {
      const f = fresh(prefer);
      const { workspace } = await f.manager.create(f.input());
      await commit(workspace, "work.txt", "work\n");
      await mkdir(join(workspace.path, "node_modules"));
      await writeFile(join(workspace.path, "node_modules", "out.bin"), "x");
      await writeFile(join(workspace.path, "scratch.txt"), "unsaved\n");
      await f.manager.remove(workspace);
      expect(existsSync(workspace.path)).toBe(false);
      expect(await refs(f.mirror, "refs/heads/nirvana-execution-*")).toEqual([]);
      expect(await git(f.mirror, "worktree", "list")).not.toContain(workspace.path);
      await f.manager.remove(workspace);
    });

    test("completes a remove that was interrupted after the directory was half deleted", async () => {
      const f = fresh(prefer);
      const { workspace } = await f.manager.create(f.input());
      await rm(join(workspace.path, ".git"), { recursive: true, force: true });
      await f.manager.remove(workspace);
      expect(existsSync(workspace.path)).toBe(false);
      expect(await refs(f.mirror, "refs/heads/nirvana-execution-*")).toEqual([]);
    });

    test("leaves the workspaces and branches of other job executions alone", async () => {
      const f = fresh(prefer);
      const { workspace: other } = await f.manager.create(f.input(`${f.id}-other`));
      const sha = await commit(other, "keep.txt", "keep\n");
      await f.manager.checkpoint(other);
      const { workspace } = await f.manager.create(f.input());
      await f.manager.remove(workspace);
      expect(existsSync(join(other.path, "keep.txt"))).toBe(true);
      expect(await git(f.mirror, "rev-parse", `refs/heads/${other.branch}`)).toBe(sha);
    });

    test("refuses a path that is not the job execution's own workspace", async () => {
      const f = fresh(prefer);
      const { workspace } = await f.manager.create(f.input());
      const forged = { ...workspace, path: join(f.dataDir, "elsewhere") } as Workspace;
      await expect(f.manager.remove(forged)).rejects.toThrow(/not the workspace of job execution/u);
      expect(existsSync(workspace.path)).toBe(true);
    });
  });
}
