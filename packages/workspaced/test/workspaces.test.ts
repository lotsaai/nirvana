import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { reconstructWorkspace, type JjWorkspace, type Workspace } from "@nirvana/workspace";
import { createWorkspaceManager, liveGroupMembers, mirrorPath } from "../src/index.ts";
import { git, isolateHome, makeUpstream, noGit, noJj, refs, until, type Upstream } from "./helpers.ts";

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
  const manager = createWorkspaceManager({ ...dirs, prefer });
  const wsRoot = dirs.worktreesDir;
  const input = (taskId = id, baseRef = "main", extra: { recover?: boolean } = {}) => ({ taskId, repo: up.bare, baseRef, ...extra });
  return { id, dataDir, dirs, wsRoot, manager, input, mirror: mirrorPath(dirs.checkoutsDir, up.bare) };
}

const commit = async (ws: Workspace, file: string, text: string) => {
  await writeFile(join(ws.path, file), text);
  await git(ws.path, "add", file);
  await git(ws.path, "commit", "-q", "-m", `add ${file}`);
  return git(ws.path, "rev-parse", "HEAD");
};

for (const [prefer, skip] of suites) {
  describe.skipIf(!!skip)(`workspace manager (${prefer} driver)`, () => {
    test("create: mirrors, fetches, pins the base commit and creates agent/<task-id> in the mirror", async () => {
      const f = fresh(prefer);
      const { workspace: ws, base } = await f.manager.create(f.input(f.id, "main"));
      expect(ws.driver).toBe(prefer);
      expect(ws.repoPath).toBe(f.mirror);
      expect(ws.path).toBe(join(f.wsRoot, f.id));
      expect(ws.branch).toBe(`agent/${f.id}`);
      expect(ws.baseSha).toBe(up.c2);
      expect(base).toEqual({ commit: up.c2, ref: "refs/heads/main" });
      expect(await git(f.mirror, "rev-parse", `refs/heads/agent/${f.id}`)).toBe(up.c2);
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
        expect(workspace.baseSha).toBe(want);
        expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(want);
      }
    });

    test("#13: an invalid base fails before anything is created", async () => {
      const f = fresh(prefer);
      for (const bad of ["main~1", "agent", "refs/pull/1/head", "nope"]) {
        await expect(f.manager.create(f.input(f.id, bad)), bad).rejects.toThrow();
        expect(existsSync(join(f.wsRoot, f.id))).toBe(false);
      }
      expect(await refs(f.mirror, "refs/heads/agent")).toEqual([]);
    });

    test("a base moved upstream after the fetch cannot change the pinned base", async () => {
      const f = fresh(prefer);
      const name = `racy-${f.id}`;
      await git(up.seed, "branch", name, up.c1);
      await git(up.seed, "push", "-q", up.bare, name);
      const { workspace, base } = await f.manager.create(f.input(f.id, name));
      expect(base.commit).toBe(up.c1);
      expect(workspace.baseSha).toBe(up.c1);
      await git(up.seed, "push", "-q", "--force", up.bare, `${up.c2}:refs/heads/${name}`);
      expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(up.c1); // the workspace stays on what was pinned
    });

    test("#4 handle: reconstructing a handle from what the daemon knows equals the one create returned", async () => {
      const f = fresh(prefer);
      const { workspace: created } = await f.manager.create(f.input());
      const rebuilt = reconstructWorkspace({ driver: prefer, root: f.wsRoot, taskId: f.id, repoPath: f.mirror, baseSha: created.baseSha });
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
      await f.manager.create(f.input(`${f.id}-warm`)); // hub and mirror exist, as they would after earlier tasks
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
      await git(f.mirror, "worktree", "add", "--no-checkout", "-b", `agent/${f.id}`, path, up.c2);
      await git(f.mirror, "worktree", "lock", "--reason", "initializing", path);
      await rm(path, { recursive: true, force: true });
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "partial"), "x");
      await expect(f.manager.create(f.input())).rejects.toThrow(/already exists/u);
      const { workspace } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(await git(workspace.path, "rev-parse", "HEAD")).toBe(up.c2);
      expect(await git(f.mirror, "worktree", "list", "--porcelain")).not.toContain("locked");
    });

    test("#4: recovery with nothing to recover, and it leaves other tasks' workspaces and branches alone", async () => {
      const f = fresh(prefer);
      const { workspace: other } = await f.manager.create(f.input(`${f.id}-other`));
      const sha = await commit(other, "keep.txt", "keep\n");
      await f.manager.checkpoint(other);
      const { workspace } = await f.manager.create(f.input(f.id, "main", { recover: true }));
      expect(existsSync(workspace.path)).toBe(true);
      expect(existsSync(other.path)).toBe(true);
      expect(await git(f.mirror, "rev-parse", `refs/heads/${other.branch}`)).toBe(sha);
    });

    test("#4: a task id that is not a plain directory name never reaches the filesystem", async () => {
      const f = fresh(prefer);
      for (const bad of ["../x", "a/b", ".hidden", "a b", ""]) {
        await expect(f.manager.create(f.input(bad, "main", { recover: true })), bad).rejects.toThrow(/invalid task id/u);
      }
    });
  });

  describe.skipIf(!!skip)(`cleanupWorkspace (${prefer} driver)`, () => {
    /** A finished session's workspace: one commit on the branch, plus ignored build output at several depths. */
    async function finished(f: ReturnType<typeof fresh>) {
      const { workspace } = await f.manager.create(f.input());
      const sha = await commit(workspace, "work.txt", "work\n");
      for (const dir of ["node_modules/pkg", "dist", "packages/a/node_modules/dep", "packages/a/.cache"]) {
        await mkdir(join(workspace.path, dir), { recursive: true });
        await writeFile(join(workspace.path, dir, "out.bin"), "x");
      }
      return { workspace, sha };
    }

    test("the strict destroy alone refuses ignored build output (the gap cleanup closes)", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      await expect(f.manager.driver.destroy(workspace)).rejects.toThrow(/ignored files/u);
    });

    test("closed: allowlisted ignored output is removed at any depth, the workspace is destroyed, the branch stays", async () => {
      const f = fresh(prefer);
      const { workspace, sha } = await finished(f);
      await f.manager.cleanup({ state: "closed", workspace, pgid: null });
      expect(existsSync(workspace.path)).toBe(false);
      expect(await git(f.mirror, "rev-parse", `refs/heads/${workspace.branch}`)).toBe(sha); // the output survives
      expect(await git(f.mirror, "worktree", "list")).not.toContain(workspace.path);
      // idempotent: cleaning up an already removed workspace is not an error
      await f.manager.cleanup({ state: "closed", workspace, pgid: null });
    });

    test("interrupted workspaces can be cleaned up too, and the agent's checkpoint is published first", async () => {
      const f = fresh(prefer);
      const { workspace, sha } = await finished(f);
      await f.manager.cleanup({ state: "interrupted", workspace, pgid: null });
      expect(await git(f.mirror, "rev-parse", `refs/heads/${workspace.branch}`)).toBe(sha);
    });

    test("an ignored .env still blocks (the driver's own refusal), and nothing but build output was touched", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      await writeFile(join(workspace.path, ".env"), "SECRET_PLACEHOLDER=1\n");
      await expect(f.manager.cleanup({ state: "closed", workspace, pgid: null })).rejects.toThrow(/\.env/u);
      expect(await readFile(join(workspace.path, ".env"), "utf8")).toBe("SECRET_PLACEHOLDER=1\n");
      expect(existsSync(join(workspace.path, "work.txt"))).toBe(true);
      expect(existsSync(join(workspace.path, "node_modules"))).toBe(false); // the allowlisted output is already gone
      expect(await git(workspace.path, "rev-parse", "--is-inside-work-tree")).toBe("true");
      // the driver's own metadata (jj's ignored .jj) is untouched: a glob-based clean would have deleted it
      await f.manager.checkpoint(workspace);
    });

    test("only ignored files go: an untracked (not ignored) file in a `target` directory is the agent's and blocks", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      await mkdir(join(workspace.path, "target"));
      await writeFile(join(workspace.path, "target", "mine.txt"), "not ignored\n");
      await expect(f.manager.cleanup({ state: "closed", workspace, pgid: null })).rejects.toThrow(/target\/mine\.txt/u);
      expect(await readFile(join(workspace.path, "target", "mine.txt"), "utf8")).toBe("not ignored\n");
    });

    test("row 4: an ignored regular file that merely has an allowlisted name is not build output and blocks", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      await writeFile(join(f.mirror, "info", "exclude"), "/dist\n"); // ignore a top-level entry `dist` ...
      await rm(join(workspace.path, "dist"), { recursive: true, force: true });
      await writeFile(join(workspace.path, "dist"), "a file, not a directory\n"); // ... which here is a file
      await expect(f.manager.cleanup({ state: "closed", workspace, pgid: null })).rejects.toThrow(/dist/u);
      expect(await readFile(join(workspace.path, "dist"), "utf8")).toBe("a file, not a directory\n");
      expect(existsSync(join(workspace.path, "node_modules"))).toBe(false); // real build directories still went
    });

    test("uncommitted work blocks, even in a state that allows cleanup", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      await writeFile(join(workspace.path, "scratch.txt"), "unsaved\n");
      await expect(f.manager.cleanup({ state: "interrupted", workspace, pgid: null })).rejects.toThrow(/uncommitted|untracked|changes/u);
      expect(await readFile(join(workspace.path, "scratch.txt"), "utf8")).toBe("unsaved\n");
    });

    test("checkpoints before deleting anything, then destroys strictly (call order through a recording driver)", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      const calls: string[] = [];
      const real = f.manager.driver;
      const spy = createWorkspaceManager({
        ...f.dirs,
        prefer,
        driver: {
          ...real,
          checkpoint: async (ws) => {
            calls.push(`checkpoint(build output present: ${existsSync(join(ws.path, "node_modules"))})`);
            await real.checkpoint(ws);
          },
          destroy: async (ws, o) => {
            calls.push(`destroy(${JSON.stringify(o ?? {})})`);
            await real.destroy(ws, o);
          },
        },
      });
      await spy.cleanup({ state: "closed", workspace, pgid: null });
      expect(calls).toEqual(["checkpoint(build output present: true)", "destroy({})"]);
    });

    test("refuses in any state but closed or interrupted and touches nothing", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      for (const state of ["claimed", "preparing", "spawning", "running", "settled", "", "CLOSED"]) {
        await expect(f.manager.cleanup({ state, workspace, pgid: null }), state).rejects.toThrow(/need closed or interrupted/u);
      }
      expect(existsSync(join(workspace.path, "node_modules"))).toBe(true);
      expect(existsSync(workspace.path)).toBe(true);
    });

    test("refuses a handle whose path is not the task's own workspace path", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      const forged = { ...workspace, path: join(f.dataDir, "elsewhere") } as Workspace;
      await expect(f.manager.cleanup({ state: "closed", workspace: forged, pgid: null })).rejects.toThrow(/not the workspace path/u);
      expect(existsSync(workspace.path)).toBe(true);
    });

    test("row 2: a live process group makes cleanup refuse, and cleanup never signals it", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      // a leader that exits at once and a grandchild that keeps running in the same group
      const p = Bun.spawn(["sh", "-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { detached: true, stdout: "pipe", cwd: workspace.path });
      const grandchild = Number((await new Response(p.stdout).text()).trim());
      await p.exited;
      try {
        expect(liveGroupMembers(p.pid)).toEqual([grandchild]);
        await expect(f.manager.cleanup({ state: "closed", workspace, pgid: p.pid })).rejects.toThrow(
          /still has live processes|pgid reused/u,
        );
        expect(liveGroupMembers(p.pid)).toEqual([grandchild]); // not killed
        expect(existsSync(join(workspace.path, "node_modules"))).toBe(true); // nothing deleted
        expect(existsSync(workspace.path)).toBe(true);
      } finally {
        try {
          process.kill(grandchild, "SIGKILL"); // one pid we spawned and read back; never a group
        } catch {} // already gone (only if the code under test killed it)
      }
      await until(() => liveGroupMembers(p.pid).length === 0, "the grandchild to die");
      // the group is now empty: the same call proceeds
      await f.manager.cleanup({ state: "closed", workspace, pgid: p.pid });
      expect(existsSync(workspace.path)).toBe(false);
    });

    test("row 2: a pgid that names a live group which is not the session's (a reused pgid) blocks, it is not killed", async () => {
      const f = fresh(prefer);
      const { workspace } = await finished(f);
      const stranger = Bun.spawn(["sleep", "60"], { detached: true }); // its own group, nothing to do with the session
      try {
        await until(() => liveGroupMembers(stranger.pid).length === 1, "the stranger to show in its group");
        await expect(f.manager.cleanup({ state: "closed", workspace, pgid: stranger.pid })).rejects.toThrow(
          /still has live processes|pgid reused/u,
        );
        expect(liveGroupMembers(stranger.pid)).toEqual([stranger.pid]);
      } finally {
        stranger.kill("SIGKILL");
        await stranger.exited;
      }
    });
  });
}

describe.skipIf(!!noGit)("manager options", () => {
  test("cleanup names must be plain directory names", () => {
    for (const bad of ["", "a/b", "..", ".git", ".jj", "*", "a b", ":(glob)x"]) {
      expect(() => createWorkspaceManager({ checkoutsDir: "/tmp/x", worktreesDir: "/tmp/y", cleanNames: [bad] }), bad).toThrow(
        /invalid cleanup name/u,
      );
    }
  });
});
