import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createJjDriver,
  jjHubPath,
  jjUnsupportedReason,
  probeTools,
  run,
  safeEnv,
  type JjWorkspace,
  type Workspace,
} from "../src/index.ts";
import { git, gitRun, isolateHome, jj, makeRepos, must } from "./helpers.ts";

const unsupported = jjUnsupportedReason(await probeTools());
if (unsupported) console.warn(`jj driver tests skipped: ${unsupported}`);

let home: Awaited<ReturnType<typeof isolateHome>>;
let seed: string;
let mirror: string;
let counter = 0;

beforeAll(async () => {
  home = await isolateHome();
  ({ seed, mirror } = await makeRepos(home.dir));
});
afterAll(async () => home.restore());

function fresh(extra: Partial<Parameters<typeof createJjDriver>[0]> = {}, repo = () => mirror) {
  const id = `j${++counter}`;
  const root = join(home.dir, "ws", id);
  const driver = createJjDriver({ root, ...extra });
  const create = async (taskId = id, baseRef = "main") => (await driver.create({ taskId, repoPath: repo(), baseRef })) as JjWorkspace;
  return { id, root, driver, create };
}

const ref = (repo: string, name: string) => git(repo, "rev-parse", "--verify", "--quiet", name);
const refExists = async (repo: string, name: string) => (await gitRun(repo, "rev-parse", "--verify", "--quiet", name)).code === 0;
const isAttached = async (ws: Workspace) => (await gitRun(ws.path, "symbolic-ref", "-q", "HEAD")).code === 0;
const commitFile = async (ws: Workspace, name: string, msg: string) => {
  await writeFile(join(ws.path, name), `${msg}\n`);
  await git(ws.path, "add", name);
  await git(ws.path, "commit", "-q", "-m", msg);
};

describe.skipIf(!!unsupported)("jj driver: create", () => {
  test("makes a colocated workspace on agent/<id>, attached HEAD, registered as a git worktree", async () => {
    const f = fresh();
    const ws = await f.create();
    const base = await git(mirror, "rev-parse", "main");
    expect(ws.driver).toBe("jj");
    expect(ws.branch).toBe(`agent/${f.id}`);
    expect(ws.workspaceName).toBe(`task-${f.id}`);
    expect(ws.path).toBe(join(f.root, f.id));
    expect(ws.hubPath.startsWith(join(f.root, ".hub"))).toBe(true);
    expect(ws.baseSha).toBe(base);
    expect(existsSync(join(ws.path, ".jj"))).toBe(true);
    expect(existsSync(join(ws.path, ".git"))).toBe(true); // plain git works in here
    expect(await git(ws.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${ws.branch}`);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(base); // exported, not just a jj bookmark
    expect(await git(mirror, "worktree", "list")).toContain(ws.path);
    expect(await git(ws.path, "status", "--porcelain", "--ignored")).toBe("!! .jj/");
    expect(JSON.parse(JSON.stringify(ws))).toEqual(ws);
  });

  test("a raw git commit advances the branch (HEAD is attached), with no checkpoint needed", async () => {
    const f = fresh();
    const ws = await f.create();
    await commitFile(ws, "raw.txt", "raw");
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(await git(ws.path, "rev-parse", "HEAD"));
  });

  test("triage 9: task id 'default' gets the workspace name task-default, and the hub's default workspace survives", async () => {
    const f = fresh();
    const ws = await f.create("default");
    expect(ws.workspaceName).toBe("task-default");
    expect(await jj(ws.hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).toBe("default\ntask-default");
    await f.driver.destroy(ws, { deleteBranch: true });
    expect(await jj(ws.hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).toBe("default");
  });

  test("triage 6: a base commit fetched into the mirror with plain git after the hub exists resolves", async () => {
    const f = fresh();
    await (
      await f.create()
    ).path; // hub now exists and has imported the mirror's refs
    const branch = `feat-${f.id}`;
    await git(seed, "checkout", "-q", "-b", branch);
    await writeFile(join(seed, `${branch}.txt`), "new base\n");
    await git(seed, "add", ".");
    await git(seed, "commit", "-q", "-m", "new base");
    const tip = await git(seed, "rev-parse", "HEAD");
    await git(seed, "checkout", "-q", "main");
    await git(mirror, "fetch", "-q", seed, `${branch}:refs/heads/${branch}`); // plain git; the hub has not seen it
    const second = await f.create(`${f.id}b`, branch);
    expect(second.baseSha).toBe(tip);
    expect(await git(second.path, "rev-parse", "HEAD")).toBe(tip);
    expect(existsSync(join(second.path, `${branch}.txt`))).toBe(true);
  });

  test("refuses an existing path or branch, never touching either", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "keep.txt"), "x\n");
    await expect(f.create()).rejects.toThrow(/workspace path already exists/u);
    expect(existsSync(join(ws.path, "keep.txt"))).toBe(true);

    // triage 4: a branch left by an earlier attempt holds someone's commits; create must not reuse or delete it.
    const g = fresh();
    const sha = await git(mirror, "rev-parse", "main");
    await git(mirror, "update-ref", `refs/heads/agent/${g.id}`, sha);
    await expect(g.create()).rejects.toThrow(/branch agent\/.* already exists/u);
    expect(await ref(mirror, `refs/heads/agent/${g.id}`)).toBe(sha);
    expect(existsSync(join(g.root, g.id))).toBe(false);
  });

  test("triage 4: rollback leaves a pre-existing hub bookmark alone and removes only what this attempt made", async () => {
    const f = fresh();
    const first = await f.create(`${f.id}x`); // creates the hub
    const hub = first.hubPath;
    const id = `${f.id}y`;
    await jj(hub, "bookmark", "create", `agent/${id}`, "-r", "main"); // exists in the hub only (an earlier crashed attempt)
    const before = await jj(hub, "log", "--no-graph", "-r", `bookmarks(exact:"agent/${id}")`, "-T", "commit_id");
    await expect(f.create(id)).rejects.toThrow();
    expect(await jj(hub, "log", "--no-graph", "-r", `bookmarks(exact:"agent/${id}")`, "-T", "commit_id")).toBe(before);
    expect(await jj(hub, "workspace", "list", "-T", 'name ++ "\\n"')).not.toContain(`task-${id}`);
    expect(existsSync(join(f.root, id))).toBe(false);
    expect(await git(mirror, "worktree", "list")).not.toContain(join(f.root, id));
  });

  test("triage 5: create fails (and rolls back) when the exported ref is not what jj reported", async () => {
    const f = fresh();
    await (
      await f.create(`${f.id}x`)
    ).path; // hub exists
    const id = `${f.id}y`;
    const lock = join(mirror, "refs", "heads", "agent", `${id}.lock`);
    await mkdir(join(mirror, "refs", "heads", "agent"), { recursive: true });
    await writeFile(lock, ""); // git's own lock file: jj cannot write this ref, and may still exit 0
    try {
      await expect(f.create(id)).rejects.toThrow(/exported ref refs\/heads\/agent\/.* is absent/u);
    } finally {
      await rm(lock, { force: true });
    }
    expect(existsSync(join(f.root, id))).toBe(false);
    expect(await refExists(mirror, `refs/heads/agent/${id}`)).toBe(false);
    // The hub is clean again: the same id can be created.
    expect((await f.create(id)).branch).toBe(`agent/${id}`);
  });

  test("refuses a non-bare repo, unsafe ids and option-like base refs", async () => {
    const f = fresh();
    await expect(f.driver.create({ taskId: f.id, repoPath: seed, baseRef: "main" })).rejects.toThrow(/bare mirror/u);
    for (const bad of ["../x", "a/b", "", "-x", "x.lock"]) {
      await expect(f.driver.create({ taskId: bad, repoPath: mirror, baseRef: "main" })).rejects.toThrow(/invalid task id/u);
    }
    await expect(f.create(f.id, "--output=/tmp/x")).rejects.toThrow(/rev-parse.*failed/u);
    await expect(f.create(f.id, "nope")).rejects.toThrow(/rev-parse.*failed/u);
    expect(existsSync(join(f.root, f.id))).toBe(false);
  });

  test("ignores the user's jj config and works without a jj identity", async () => {
    const cfgDir = join(home.dir, "home", ".config", "jj");
    await mkdir(cfgDir, { recursive: true });
    await writeFile(join(cfgDir, "config.toml"), 'ui.paginate = "always"\nui.pager = "false"\nui.default-command = ["bogus"]\n');
    const saved = { u: process.env.JJ_USER, e: process.env.JJ_EMAIL, c: process.env.JJ_CONFIG };
    delete process.env.JJ_USER;
    delete process.env.JJ_EMAIL;
    delete process.env.JJ_CONFIG;
    try {
      const f = fresh();
      const ws = await f.create();
      await f.driver.destroy(ws, { deleteBranch: true });
      expect(existsSync(ws.path)).toBe(false);
    } finally {
      await rm(join(cfgDir, "config.toml"), { force: true });
      for (const [k, v] of [
        ["JJ_USER", saved.u],
        ["JJ_EMAIL", saved.e],
        ["JJ_CONFIG", saved.c],
      ] as const)
        if (v !== undefined) process.env[k] = v;
    }
  });
});

describe.skipIf(!!unsupported)("jj driver: hub initialization is serialized (triage 8)", () => {
  test("concurrent creates initialize the hub exactly once, one at a time", async () => {
    let inits = 0;
    let active = 0;
    let maxActive = 0;
    const f = fresh({
      beforeHubInit: async () => {
        inits++;
        maxActive = Math.max(maxActive, ++active);
        await Bun.sleep(100); // widen the window a racing creator would need
        active--;
      },
    });
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => f.create(`${f.id}-${n}`)));
    expect(results).toHaveLength(6);
    expect(inits).toBe(1);
    expect(maxActive).toBe(1);
    expect(new Set(results.map((w) => w.hubPath)).size).toBe(1);
    expect((await readdir(join(f.root, ".hub"))).filter((e) => !e.includes("."))).toHaveLength(1); // no tmp/lock leftovers
    const names = (await jj(must(results[0], "first result").hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).split("\n");
    expect(names.sort()).toEqual(["default", ...results.map((w) => w.workspaceName)].sort());
  });

  test("a held lock file blocks hub initialization until released (cross-process half)", async () => {
    const probeDriver = fresh();
    // Learn where this root's hub lives, then put the situation back: hub absent, its lock held by "another process".
    const first = await probeDriver.create();
    const hub = first.hubPath;
    await probeDriver.driver.destroy(first, { deleteBranch: true });
    await rm(hub, { recursive: true, force: true });
    await mkdir(`${hub}.lock`);
    let done = false;
    const pending = probeDriver.create(`${probeDriver.id}-held`).then((w) => {
      done = true;
      return w;
    });
    await Bun.sleep(400);
    expect(done).toBe(false); // still waiting on the lock
    expect(existsSync(hub)).toBe(false);
    await rm(`${hub}.lock`, { recursive: true });
    const ws = await pending;
    expect(existsSync(ws.hubPath)).toBe(true);
  });

  test("separate processes racing to create the first workspace all succeed on one hub", async () => {
    const f = fresh();
    const script = join(import.meta.dir, "fixtures", "create-one.ts");
    const procs = [1, 2, 3, 4].map((n) =>
      run([process.execPath, script, f.root, mirror, `${f.id}-p${n}`], home.dir, safeEnv(), { timeoutMs: 60_000 }),
    );
    const out = await Promise.all(procs);
    for (const r of out) expect(r.stderr + r.stdout).toContain('"driver":"jj"');
    for (const r of out) expect(r.code).toBe(0);
    expect((await readdir(join(f.root, ".hub"))).filter((e) => !e.includes("."))).toHaveLength(1);
  });

  // git reads every worktrees/* admin dir of the mirror during `worktree add`; a concurrent add has created its dir before
  // it has written commondir, and the reader dies with "failed to read .../commondir". The add must wait for it.
  test("a workspace add waits while another add is mid-flight in the same mirror", async () => {
    const f = fresh();
    await f.create(`${f.id}-a`); // the hub exists now, so only the worktree add is left to serialize
    const admin = join(mirror, "worktrees", `${f.id}-half`);
    const lock = `${jjHubPath(f.root, mirror)}.worktrees.lock`;
    // What a concurrent `git worktree add` leaves for a moment: its admin dir exists, its commondir is still empty.
    await mkdir(admin, { recursive: true });
    await writeFile(join(admin, "gitdir"), join(home.dir, "nowhere", ".git"));
    await writeFile(join(admin, "HEAD"), "ref: refs/heads/half\n");
    await writeFile(join(admin, "commondir"), "");
    await mkdir(lock); // ...and that other add holds the worktree lock
    try {
      let settled = false;
      const outcome = f
        .create(`${f.id}-b`)
        .then(
          () => "created",
          (e: Error) => e.message,
        )
        .finally(() => void (settled = true));
      await Bun.sleep(500);
      expect(settled).toBe(false); // waiting for the lock, not racing the half-written admin dir
      await rm(admin, { recursive: true, force: true }); // the other add finishes...
      await rm(lock, { recursive: true, force: true }); // ...and releases
      expect(await outcome).toBe("created");
    } finally {
      await rm(admin, { recursive: true, force: true });
      await rm(lock, { recursive: true, force: true });
    }
    expect(await git(mirror, "worktree", "list")).toContain(`${f.id}-b`);
  }, 30_000);
});

describe.skipIf(!!unsupported)("jj driver: checkpoint", () => {
  test("publishes a jj-made commit to the branch (it does not follow by itself) and re-attaches HEAD", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "j.txt"), "jj work\n");
    await jj(ws.path, "commit", "-m", "jj work"); // detaches git HEAD; the bookmark stays behind
    const tip = await git(ws.path, "rev-parse", "HEAD");
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(ws.baseSha);
    expect(await isAttached(ws)).toBe(false);
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
    expect(await isAttached(ws)).toBe(true); // branch == HEAD, so attaching is safe
    expect(await git(ws.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${ws.branch}`);
    await f.driver.checkpoint(ws); // idempotent
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
  });

  test("triage 11: publishes the finalized tip, never a non-empty working-copy @; leaves uncommitted files alone", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "done.txt"), "done\n");
    await jj(ws.path, "commit", "-m", "done");
    const finalized = await git(ws.path, "rev-parse", "HEAD");
    await writeFile(join(ws.path, "wip.txt"), "unfinished\n"); // lands in @ on the next jj snapshot
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(finalized);
    expect(await Bun.file(join(ws.path, "wip.txt")).text()).toBe("unfinished\n");
    expect(await jj(ws.path, "log", "--no-graph", "-r", "@", "-T", "empty")).toBe("false");
  });

  test("triage 11: HEAD is not re-attached when the branch is not at HEAD (empty commit on top)", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "x.txt"), "x\n");
    await jj(ws.path, "commit", "-m", "x");
    const x = await git(ws.path, "rev-parse", "HEAD");
    await jj(ws.path, "new", "-m", "empty on top");
    await jj(ws.path, "new"); // HEAD is now an empty commit above x
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(x); // empty commits are not the tip
    expect(await isAttached(ws)).toBe(false);
  });

  test("amendment 3: the tip is computed from the workspace's base, not a literal main (repo without main)", async () => {
    const dir = join(home.dir, "trunk-repo");
    await mkdir(dir, { recursive: true });
    const trunkSeed = join(dir, "seed");
    await run(["git", "init", "-q", "-b", "trunk", trunkSeed], dir, safeEnv());
    await writeFile(join(trunkSeed, "t.txt"), "t\n");
    await git(trunkSeed, "add", ".");
    await git(trunkSeed, "commit", "-q", "-m", "t");
    const trunkMirror = join(dir, "mirror.git");
    await run(["git", "clone", "-q", "--mirror", trunkSeed, trunkMirror], dir, safeEnv());
    expect(await refExists(trunkMirror, "refs/heads/main")).toBe(false);
    const f = fresh({}, () => trunkMirror);
    const ws = await f.create(f.id, "trunk");
    await writeFile(join(ws.path, "w.txt"), "w\n");
    await jj(ws.path, "commit", "-m", "w");
    const tip = await git(ws.path, "rev-parse", "HEAD");
    await f.driver.checkpoint(ws);
    expect(await ref(trunkMirror, `refs/heads/${ws.branch}`)).toBe(tip);
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
  });

  test("amendment 3: a base that is not main (a feature branch with its own commits) is respected", async () => {
    const f = fresh();
    const featBranch = `feat-base-${f.id}`;
    await git(seed, "checkout", "-q", "-b", featBranch);
    await commitFileIn(seed, "feat.txt", "feat commit");
    await git(seed, "checkout", "-q", "main");
    await git(mirror, "fetch", "-q", seed, `${featBranch}:refs/heads/${featBranch}`);
    const ws = await f.create(f.id, featBranch);
    await writeFile(join(ws.path, "mine.txt"), "mine\n");
    await jj(ws.path, "commit", "-m", "mine");
    const tip = await git(ws.path, "rev-parse", "HEAD");
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
    expect(await git(mirror, "rev-parse", `${ws.branch}~1`)).toBe(ws.baseSha);
  });

  test("never moves the branch sideways: a diverged bookmark is left and destroy refuses", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "a.txt"), "a\n");
    await jj(ws.path, "commit", "-m", "A");
    await jj(ws.path, "bookmark", "set", ws.branch, "-r", "@-"); // bookmark = A
    const a = await ref(mirror, `refs/heads/${ws.branch}`);
    await jj(ws.path, "new", `commit_id(${ws.baseSha})`);
    await writeFile(join(ws.path, "b.txt"), "b\n");
    await jj(ws.path, "commit", "-m", "B"); // B is a sibling of A
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(a);
    await expect(f.driver.destroy(ws)).rejects.toThrow(/not reachable from agent\//u);
    expect(existsSync(ws.path)).toBe(true);
    const b = await git(ws.path, "rev-parse", "HEAD");
    await jj(ws.path, "bookmark", "set", ws.branch, "--allow-backwards", "-r", "@-");
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(b);
  });

  test("is a no-op for a removed workspace", async () => {
    const f = fresh();
    const ws = await f.create();
    await f.driver.destroy(ws);
    await f.driver.checkpoint(ws);
  });
});

async function commitFileIn(dir: string, name: string, msg: string) {
  await writeFile(join(dir, name), `${msg}\n`);
  await git(dir, "add", name);
  await git(dir, "commit", "-q", "-m", msg);
}

describe.skipIf(!!unsupported)("jj driver: destroy", () => {
  test("accepts a jj-made commit without an explicit checkpoint, and a rewritten (described) one", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "j.txt"), "jj work\n");
    await jj(ws.path, "commit", "-m", "first");
    await jj(ws.path, "describe", "-r", "@-", "-m", "reworded"); // rewrites the commit; the old id stays in the HEAD reflog
    const tip = await git(ws.path, "rev-parse", "HEAD");
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
    expect(await git(mirror, "log", "-1", "--format=%s", ws.branch)).toBe("reworded");
    expect((await jj(ws.hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).includes(ws.workspaceName)).toBe(false);
    expect(await git(mirror, "worktree", "list")).not.toContain(ws.path);
  });

  test("saves a raw detached-HEAD commit via checkpoint instead of losing it", async () => {
    const f = fresh();
    const ws = await f.create();
    await git(ws.path, "checkout", "-q", "--detach");
    await commitFile(ws, "d.txt", "detached work");
    const tip = await git(ws.path, "rev-parse", "HEAD");
    await f.driver.destroy(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
  });

  describe("refuses and keeps every file", () => {
    const cases: Array<[string, (ws: Workspace) => Promise<void>, RegExp]> = [
      ["a modified tracked file", (ws) => writeFile(join(ws.path, "README.md"), "edit\n"), /uncommitted, untracked or ignored/u],
      [
        "a staged-only file",
        async (ws) => {
          await writeFile(join(ws.path, "s.txt"), "s\n");
          await git(ws.path, "add", "s.txt");
        },
        /uncommitted, untracked or ignored/u,
      ],
      ["an untracked file", (ws) => writeFile(join(ws.path, "u.txt"), "u\n"), /uncommitted, untracked or ignored/u],
      [
        "a large untracked file jj refuses to snapshot",
        (ws) => writeFile(join(ws.path, "big.bin"), Buffer.alloc(2 * 1024 * 1024, 1)),
        /big\.bin/u,
      ],
      ["an ignored-only file", (ws) => writeFile(join(ws.path, "local.ignored"), "secret\n"), /local\.ignored/u],
    ];
    for (const [name, setup, re] of cases) {
      test(name, async () => {
        const f = fresh();
        const ws = await f.create();
        await setup(ws);
        await expect(f.driver.destroy(ws)).rejects.toThrow(re);
        expect(existsSync(ws.path)).toBe(true);
        await f.driver.destroy(ws, { discardChanges: true });
        expect(existsSync(ws.path)).toBe(false);
      });
    }

    test("skip-worktree and assume-unchanged edits (git status cannot see them)", async () => {
      const f = fresh();
      const ws = await f.create();
      await commitFile(ws, "a.txt", "a");
      await commitFile(ws, "b.txt", "b");
      for (const [file, flag] of [
        ["a.txt", "--skip-worktree"],
        ["b.txt", "--assume-unchanged"],
      ] as const) {
        await git(ws.path, "update-index", flag, file);
        await writeFile(join(ws.path, file), "hidden edit\n");
        expect(await git(ws.path, "status", "--porcelain")).toBe("");
        await expect(f.driver.destroy(ws)).rejects.toThrow(/skip-worktree|assume-unchanged/u);
        expect(await Bun.file(join(ws.path, file)).text()).toBe("hidden edit\n");
        await git(ws.path, "update-index", flag.replace("--", "--no-"), file);
        await git(ws.path, "checkout", "--", file);
      }
      await f.driver.destroy(ws);
    });
  });

  test("a file that appears right before removal survives (removal is not forced)", async () => {
    const f = fresh({ beforeRemove: async (w) => void (await writeFile(join(w.path, "late.txt"), "raced in\n")) });
    const ws = await f.create();
    await expect(f.driver.destroy(ws)).rejects.toThrow(/worktree remove.*failed/u);
    expect(existsSync(join(ws.path, "late.txt"))).toBe(true);
  });

  test("discardChanges removes the workspace but the snapshotted commit stays visible in the hub", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "scratch.txt"), "scratch\n");
    await jj(ws.path, "st"); // snapshot into @
    const at = await jj(ws.path, "log", "--no-graph", "-r", "@", "-T", "commit_id");
    await f.driver.destroy(ws, { discardChanges: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(await jj(ws.hubPath, "log", "--no-graph", "-r", `commit_id(${at})`, "-T", "commit_id")).toBe(at);
  });

  test("is idempotent, and deleteBranch removes the git ref (verified after export)", async () => {
    const f = fresh();
    const ws = await f.create();
    await f.driver.destroy(ws, { deleteBranch: true });
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
    await f.driver.destroy(ws, { deleteBranch: true });
    await f.driver.destroy(ws);
  });

  test("triage 5: a branch ref that survives deleteBranch is reported, not trusted", async () => {
    const f = fresh();
    const ws = await f.create();
    const lock = `${join(mirror, "refs", "heads", ws.branch)}.lock`;
    await writeFile(lock, ""); // jj cannot delete the ref while git's lock file exists
    try {
      await expect(f.driver.destroy(ws, { deleteBranch: true })).rejects.toThrow(/exported ref .* is [0-9a-f]{40}, expected absent/u);
    } finally {
      await rm(lock, { force: true });
    }
    await f.driver.destroy(ws, { deleteBranch: true });
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
  });
});

describe.skipIf(!!unsupported)("jj driver: exec", () => {
  test("default jj identity, caller override wins, worker secrets do not leak", async () => {
    const f = fresh();
    const ws = await f.create();
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const r = await f.driver.exec(ws, ["env"], { EXTRA_VAR: "ok" });
      expect(r.stdout).toContain("JJ_USER=nirvana");
      expect(r.stdout).toContain("EXTRA_VAR=ok");
      expect(r.stdout).not.toContain("NIRVANA_TEST_SECRET");
      const o = await f.driver.exec(ws, ["env"], { JJ_USER: "agent" });
      expect(o.stdout).toContain("JJ_USER=agent");
      expect((await f.driver.exec(ws, ["git", "status", "--porcelain"])).code).toBe(0);
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
    }
  });

  test("refuses handles that belong to the other driver", async () => {
    const f = fresh();
    const alien = {
      driver: "worktree",
      taskId: "x",
      path: "/tmp/x",
      branch: "agent/x",
      repoPath: mirror,
      baseSha: "0".repeat(40),
    } as const;
    await expect(f.driver.destroy(alien)).rejects.toThrow(/cannot destroy a worktree workspace/u);
    await expect(f.driver.checkpoint(alien)).rejects.toThrow(/cannot checkpoint a worktree workspace/u);
  });
});

describe.skipIf(!!unsupported)("jj driver: review fixes (codex round)", () => {
  // Each jj command that touches the blocked ref waits ~0.4s for the lock; ~4s locally, so a slow runner needs headroom.
  test("fix 1: a checkpoint retry re-verifies the git ref; it fails while the ref is blocked and repairs it once unblocked", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "k.txt"), "k\n");
    await jj(ws.path, "commit", "-m", "k");
    const tip = await git(ws.path, "rev-parse", "HEAD");
    const lock = `${join(mirror, "refs", "heads", ws.branch)}.lock`;
    await writeFile(lock, "");
    try {
      await expect(f.driver.checkpoint(ws)).rejects.toThrow(/exported ref/u);
      await expect(f.driver.checkpoint(ws)).rejects.toThrow(/exported ref/u);
    } finally {
      await rm(lock, { force: true });
    }
    // Unblocked, the retry repairs the branch, and destroy is then allowed.
    await f.driver.destroy(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
  }, 30_000);

  // Three rounds of two racing creates, ~1.8s locally; explicit timeout for slower runners.
  test("fix 2: a create that loses a race for the same task id never touches the winner's workspace", async () => {
    for (let round = 0; round < 3; round++) {
      const f = fresh();
      await f.create(`${f.id}hub`); // hub exists, so both racers get straight to workspace add
      const results = await Promise.allSettled([f.create(), f.create()]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const winner = (results.find((r) => r.status === "fulfilled") as PromiseFulfilledResult<JjWorkspace>).value;
      expect(existsSync(join(winner.path, ".jj"))).toBe(true);
      expect((await jj(winner.hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).split("\n")).toContain(winner.workspaceName);
      expect(await git(winner.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${winner.branch}`);
      expect(await refExists(mirror, `refs/heads/${winner.branch}`)).toBe(true);
      await f.driver.destroy(winner, { deleteBranch: true });
    }
  }, 30_000);

  test("fix 3: checkpoint does not publish an intermediate commit while a rebase is in progress", async () => {
    const f = fresh();
    const ws = await f.create();
    await git(ws.path, "checkout", "-q", "--detach");
    await commitFile(ws, "a.txt", "A");
    await commitFile(ws, "b.txt", "B");
    const r = await gitRun(ws.path, "-c", "sequence.editor=sed -i s/^pick/edit/", "rebase", "-i", "HEAD~2");
    expect(r.code).toBe(0); // stopped at A, rebase in progress
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(ws.baseSha);
    await git(ws.path, "rebase", "--abort");
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(ws.baseSha);
  });

  test("fix 4: deleteBranch works after plain git moved the branch behind the hub's back", async () => {
    const f = fresh();
    const ws = await f.create();
    await f.driver.destroy(ws); // branch stays; the hub last saw it at the base
    const moved = await git(mirror, "commit-tree", "-p", ws.baseSha, "-m", "moved", `${ws.baseSha}^{tree}`);
    await git(mirror, "update-ref", `refs/heads/${ws.branch}`, moved);
    await git(mirror, "update-ref", `refs/heads/keeper-${f.id}`, moved); // another ref holds it, so deleting is safe
    await f.driver.destroy(ws, { deleteBranch: true });
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
    expect(await ref(mirror, `refs/heads/keeper-${f.id}`)).toBe(moved);
  });

  // The child holds the hub lock for 1.5s on purpose (~1.8s locally); explicit timeout for slower runners.
  test("fix 5: a hub lock held by a live initializer is not reclaimed as stale", async () => {
    const f = fresh({ lockStaleMs: 300 });
    const script = join(import.meta.dir, "fixtures", "create-one.ts");
    // Child holds the lock for 1.5s (5x the stale threshold) while initializing.
    const child = run([process.execPath, script, f.root, mirror, `${f.id}-c`, "300", "1500"], home.dir, safeEnv(), { timeoutMs: 60_000 });
    const lockDir = () =>
      readdir(join(f.root, ".hub")).then(
        (e) => e.some((n) => n.endsWith(".lock")),
        () => false,
      );
    while (!(await lockDir())) await Bun.sleep(10);
    let inits = 0;
    const mine = createJjDriver({ root: f.root, lockStaleMs: 300, beforeHubInit: () => void inits++ });
    const ws = (await mine.create({ taskId: `${f.id}-m`, repoPath: mirror, baseRef: "main" })) as JjWorkspace;
    const c = await child;
    expect(c.code).toBe(0);
    expect(inits).toBe(0); // the child's init was respected; we never initialized a second hub
    expect(ws.hubPath).toBe(JSON.parse(c.stdout).hubPath);
  }, 30_000);

  /** Block the export, let checkpoint fail, then move the git branch with plain git: the bookmark gets two targets. */
  async function conflictedBookmark() {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "k.txt"), "k\n");
    await jj(ws.path, "commit", "-m", "k");
    const lock = `${join(mirror, "refs", "heads", ws.branch)}.lock`;
    await writeFile(lock, ""); // export blocked: the jj bookmark moves, the git branch stays at the base
    try {
      await expect(f.driver.checkpoint(ws)).rejects.toThrow(/exported ref/u);
    } finally {
      await rm(lock, { force: true });
    }
    const other = await git(mirror, "commit-tree", "-p", ws.baseSha, "-m", "elsewhere", `${ws.baseSha}^{tree}`);
    await git(mirror, "update-ref", `refs/heads/${ws.branch}`, other);
    return { f, ws };
  }

  // Blocks the ref export first (~0.4s per jj command waiting on the lock); ~1.3s locally, explicit timeout for slower runners.
  test("fix A: checkpoint throws, naming the bookmark, when it has more than one target", async () => {
    const { f, ws } = await conflictedBookmark();
    await expect(f.driver.checkpoint(ws)).rejects.toThrow(new RegExp(`${ws.branch}.*conflict`, "u"));
  }, 30_000);

  // Blocks the ref export first (~0.4s per jj command waiting on the lock); ~1.3s locally, explicit timeout for slower runners.
  test("fix A: non-discard destroy refuses a conflicted task bookmark and keeps the workspace", async () => {
    const { f, ws } = await conflictedBookmark();
    await expect(f.driver.destroy(ws)).rejects.toThrow(new RegExp(`${ws.branch}.*conflict`, "u"));
    expect(existsSync(ws.path)).toBe(true);
  }, 30_000);

  test("fix 2: a bookmark conflicted between a deletion and a commit is detected (checkpoint throws, destroy refuses)", async () => {
    const f = fresh();
    const ws = await f.create();
    const lock = `${join(mirror, "refs", "heads", ws.branch)}.lock`;
    await writeFile(lock, ""); // the deletion cannot be exported
    try {
      await jj(ws.path, "bookmark", "delete", ws.branch);
    } finally {
      await rm(lock, { force: true });
    }
    const other = await git(mirror, "commit-tree", "-p", ws.baseSha, "-m", "elsewhere", `${ws.baseSha}^{tree}`);
    await git(mirror, "update-ref", `refs/heads/${ws.branch}`, other); // plain git advances the branch jj deleted
    await expect(f.driver.checkpoint(ws)).rejects.toThrow(new RegExp(`bookmark ${ws.branch} is conflicted`, "u"));
    await expect(f.driver.destroy(ws)).rejects.toThrow(new RegExp(`bookmark ${ws.branch} is conflicted`, "u"));
    expect(existsSync(ws.path)).toBe(true);
  });
});
