import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readdir, realpath, rm, stat, watch, writeFile } from "node:fs/promises";
import { basename, join, normalize } from "node:path";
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
import { brand, git, gitRun, isolateHome, jj, JJ_TEST_CONFIG, makeRepos, must } from "./helpers.ts";

// These tests each run a series of real Git and jj commands, whose startup takes longer on Windows.
setDefaultTimeout(20_000);

const unsupported = jjUnsupportedReason(await probeTools());
if (unsupported) console.warn(`jj driver tests skipped: ${unsupported}`);

let home: Awaited<ReturnType<typeof isolateHome>>;
let seed: string;
let mirror: string;
let counter = 0;

beforeAll(async () => {
  home = await isolateHome();
  // Git lists worktrees under the real directory, not aliases such as /var on macOS.
  home.dir = await realpath(home.dir);
  ({ seed, mirror } = await makeRepos(home.dir));
});
afterAll(async () => home.restore());

function fresh(extra: Partial<Parameters<typeof createJjDriver>[0]> = {}, repo = () => mirror) {
  const id = `j${++counter}`;
  const root = join(home.dir, "ws", id);
  const driver = createJjDriver({ root, ...extra });
  const create = async (executionId = id, baseRef = "main") =>
    (await driver.create({ executionId: brand(executionId), repoPath: repo(), baseRef })) as JjWorkspace;
  return { id, root, driver, create };
}

const ref = (repo: string, name: string) => git(repo, "rev-parse", "--verify", "--quiet", name);
const refExists = async (repo: string, name: string) => (await gitRun(repo, "rev-parse", "--verify", "--quiet", name)).code === 0;
const isAttached = async (ws: Workspace) => (await gitRun(ws.path, "symbolic-ref", "-q", "HEAD")).code === 0;
const gitWorktreePaths = async (repo: string) =>
  (await git(repo, "worktree", "list", "--porcelain", "-z"))
    .split("\0")
    .filter((field) => field.startsWith("worktree "))
    .map((field) => normalize(field.slice("worktree ".length)));
const commitFile = async (ws: Workspace, name: string, msg: string) => {
  await writeFile(join(ws.path, name), `${msg}\n`);
  await git(ws.path, "add", name);
  await git(ws.path, "commit", "-q", "-m", msg);
};

describe.skipIf(!!unsupported)("jj driver: create", () => {
  test("makes a colocated workspace on nirvana-execution-<id>, attached HEAD, registered as a git worktree", async () => {
    const f = fresh();
    const ws = await f.create();
    const base = await git(mirror, "rev-parse", "main");
    expect(ws.driver).toBe("jj");
    expect<string>(ws.branch).toBe(`nirvana-execution-${f.id}`);
    expect(ws.workspaceName).toBe(`exec-${f.id}`);
    expect(ws.path).toBe(join(f.root, f.id));
    expect(ws.hubPath.startsWith(join(f.root, ".hub"))).toBe(true);
    expect<string>(ws.baseSha).toBe(base);
    expect(existsSync(join(ws.path, ".jj"))).toBe(true);
    expect(existsSync(join(ws.path, ".git"))).toBe(true); // plain git works in here
    expect(await git(ws.path, "symbolic-ref", "HEAD")).toBe(`refs/heads/${ws.branch}`);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(base); // exported, not just a jj bookmark
    expect(await gitWorktreePaths(mirror)).toContain(ws.path);
    expect(await git(ws.path, "status", "--porcelain", "--ignored")).toBe("!! .jj/");
    expect(JSON.parse(JSON.stringify(ws))).toEqual(ws);
  });

  test("a raw git commit advances the branch (HEAD is attached), with no checkpoint needed", async () => {
    const f = fresh();
    const ws = await f.create();
    await commitFile(ws, "raw.txt", "raw");
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(await git(ws.path, "rev-parse", "HEAD"));
  });

  test("triage 9: job execution id 'default' gets the workspace name exec-default, and the hub's default workspace survives", async () => {
    const f = fresh();
    const ws = await f.create("default");
    expect(ws.workspaceName).toBe("exec-default");
    expect(await jj(ws.hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).toBe("default\nexec-default");
    await f.driver.destroy(ws);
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
    expect<string>(second.baseSha).toBe(tip);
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
    await git(mirror, "update-ref", `refs/heads/nirvana-execution-${g.id}`, sha);
    await expect(g.create()).rejects.toThrow(/branch nirvana-execution-.* already exists/u);
    expect(await ref(mirror, `refs/heads/nirvana-execution-${g.id}`)).toBe(sha);
    expect(existsSync(join(g.root, g.id))).toBe(false);
  });

  test("triage 4: rollback leaves a pre-existing hub bookmark alone and removes only what this attempt made", async () => {
    const f = fresh();
    const first = await f.create(`${f.id}x`); // creates the hub
    const hub = first.hubPath;
    const id = `${f.id}y`;
    await jj(hub, "bookmark", "create", `nirvana-execution-${id}`, "-r", "main"); // exists in the hub only (an earlier crashed attempt)
    const before = await jj(hub, "log", "--no-graph", "-r", `bookmarks(exact:"nirvana-execution-${id}")`, "-T", "commit_id");
    await expect(f.create(id)).rejects.toThrow();
    expect(await jj(hub, "log", "--no-graph", "-r", `bookmarks(exact:"nirvana-execution-${id}")`, "-T", "commit_id")).toBe(before);
    expect(await jj(hub, "workspace", "list", "-T", 'name ++ "\\n"')).not.toContain(`exec-${id}`);
    expect(existsSync(join(f.root, id))).toBe(false);
    expect(await gitWorktreePaths(mirror)).not.toContain(join(f.root, id));
  });

  test("triage 5: create fails (and rolls back) when git cannot write the branch", async () => {
    const f = fresh();
    await (
      await f.create(`${f.id}x`)
    ).path; // hub exists
    const id = `${f.id}y`;
    const lock = join(mirror, "refs", "heads", `nirvana-execution-${id}.lock`);
    await writeFile(lock, ""); // git's own lock file: the ref cannot be written
    try {
      await expect(f.create(id)).rejects.toThrow(/update-ref.*failed/u);
    } finally {
      await rm(lock, { force: true });
    }
    expect(existsSync(join(f.root, id))).toBe(false);
    expect(await refExists(mirror, `refs/heads/nirvana-execution-${id}`)).toBe(false);
    // The hub is clean again: the same id can be created.
    expect<string>((await f.create(id)).branch).toBe(`nirvana-execution-${id}`);
  });

  test("refuses a non-bare repo, unsafe ids and option-like base refs", async () => {
    const f = fresh();
    await expect(f.driver.create({ executionId: brand(f.id), repoPath: seed, baseRef: "main" })).rejects.toThrow(/bare mirror/u);
    for (const bad of ["../x", "a/b", "", "-x", "x.lock"]) {
      await expect(f.driver.create({ executionId: brand(bad), repoPath: mirror, baseRef: "main" })).rejects.toThrow(
        /invalid job execution id/u,
      );
    }
    await expect(f.create(f.id, "--output=/tmp/x")).rejects.toThrow(/rev-parse.*failed/u);
    await expect(f.create(f.id, "nope")).rejects.toThrow(/rev-parse.*failed/u);
    expect(existsSync(join(f.root, f.id))).toBe(false);
  });

  test("works with a user jj config that colors output and sets a pager and a default command", async () => {
    const cfg = join(home.dir, "home", ".config", "jj", "config.toml");
    await writeFile(cfg, `${JJ_TEST_CONFIG}[ui]\ncolor = "always"\npager = "false"\ndefault-command = ["bogus"]\n`);
    try {
      const f = fresh();
      const ws = await f.create();
      await f.driver.destroy(ws);
      expect(existsSync(ws.path)).toBe(false);
    } finally {
      await writeFile(cfg, JJ_TEST_CONFIG);
    }
  });
});

describe.skipIf(!!unsupported)("jj driver: hub initialization is serialized (triage 8)", () => {
  test("concurrent creates initialize the hub exactly once, one at a time", async () => {
    let inits = 0;
    let active = 0;
    let maxActive = 0;
    let waiting = 0;
    const everyone = Promise.withResolvers<null>();
    const f = fresh({
      beforeHubInit: async () => {
        inits++;
        maxActive = Math.max(maxActive, ++active);
        if (inits > 1) everyone.resolve(null); // it should have waited
        await everyone.promise;
        active--;
      },
      onLockWait: (lock) => {
        if (lock === `${jjHubPath(f.root, mirror)}.lock` && ++waiting === 5) everyone.resolve(null);
      },
    });
    const results = await Promise.all([1, 2, 3, 4, 5, 6].map((n) => f.create(`${f.id}-${n}`)));
    expect(results).toHaveLength(6);
    expect(inits).toBe(1);
    expect(maxActive).toBe(1);
    expect(new Set(results.map((w) => w.hubPath)).size).toBe(1);
    expect(await readdir(join(f.root, ".hub"))).toEqual([basename(jjHubPath(f.root, mirror))]); // no staging or lock directories left
    const names = (await jj(must(results[0], "first result").hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).split("\n");
    expect(names.sort()).toEqual(["default", ...results.map((w) => w.workspaceName)].sort());
  });

  test("a held lock file blocks hub initialization until released (cross-process half)", async () => {
    const waiting = Promise.withResolvers<string>();
    const probeDriver = fresh({ onLockWait: waiting.resolve });
    // Learn where this root's hub lives, then put the situation back: hub absent, its lock held by "another process".
    const first = await probeDriver.create();
    const hub = first.hubPath;
    await probeDriver.driver.destroy(first);
    await rm(hub, { recursive: true, force: true });
    await mkdir(`${hub}.lock`);
    let done = false;
    const pending = probeDriver.create(`${probeDriver.id}-held`).then((w) => {
      done = true;
      return w;
    });
    expect(await Promise.race([waiting.promise, pending])).toBe(`${hub}.lock`);
    expect(done).toBe(false); // still waiting on the lock
    expect(existsSync(hub)).toBe(false);
    await rm(`${hub}.lock`, { recursive: true });
    const ws = await pending;
    expect(existsSync(ws.hubPath)).toBe(true);
  });

  test("separate processes racing to create the first workspace all succeed on one hub", async () => {
    const f = fresh();
    const script = join(import.meta.dir, "fixtures", "create-one.ts");
    const procs = [1, 2, 3, 4].map((n) => run([process.execPath, script, f.root, mirror, `${f.id}-p${n}`], home.dir));
    const out = await Promise.all(procs);
    for (const r of out) expect(r.stderr + r.stdout).toContain('"driver":"jj"');
    for (const r of out) expect(r.code).toBe(0);
    expect(await readdir(join(f.root, ".hub"))).toEqual([basename(jjHubPath(f.root, mirror))]);
  });

  // git reads every worktrees/* admin dir of the mirror during `worktree add`; a concurrent add has created its dir before
  // it has written commondir, and the reader dies with "failed to read .../commondir". The add must wait for it.
  test("a workspace add waits while another add is mid-flight in the same mirror", async () => {
    const waiting = Promise.withResolvers<string>();
    const f = fresh({ onLockWait: waiting.resolve });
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
      expect(await Promise.race([waiting.promise, outcome])).toBe(lock); // waiting for the lock, not racing the half-written admin dir
      expect(settled).toBe(false);
      await rm(admin, { recursive: true, force: true }); // the other add finishes...
      await rm(lock, { recursive: true, force: true }); // ...and releases
      expect(await outcome).toBe("created");
    } finally {
      await rm(admin, { recursive: true, force: true });
      await rm(lock, { recursive: true, force: true });
    }
    expect(await gitWorktreePaths(mirror)).toContain(join(f.root, `${f.id}-b`));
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

  test("checkpoint leaves a diverged bookmark alone", async () => {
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
  test("forgets the workspace and its branch even after a rewritten commit", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "j.txt"), "jj work\n");
    await jj(ws.path, "commit", "-m", "first");
    await jj(ws.path, "describe", "-r", "@-", "-m", "reworded"); // rewrites the commit; the old id stays in the HEAD reflog
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
    expect((await jj(ws.hubPath, "workspace", "list", "-T", 'name ++ "\\n"')).includes(ws.workspaceName)).toBe(false);
    expect(await gitWorktreePaths(mirror)).not.toContain(ws.path);
  });

  test("an explicit checkpoint saves a raw detached-HEAD commit", async () => {
    const f = fresh();
    const ws = await f.create();
    await git(ws.path, "checkout", "-q", "--detach");
    await commitFile(ws, "d.txt", "detached work");
    const tip = await git(ws.path, "rev-parse", "HEAD");
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(tip);
  });

  test("discard removes the workspace without deleting existing snapshots in the hub", async () => {
    const f = fresh();
    const ws = await f.create();
    await writeFile(join(ws.path, "scratch.txt"), "scratch\n");
    await jj(ws.path, "st"); // snapshot into @
    const at = await jj(ws.path, "log", "--no-graph", "-r", "@", "-T", "commit_id");
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
    expect(await jj(ws.hubPath, "log", "--no-graph", "-r", `commit_id(${at})`, "-T", "commit_id")).toBe(at);
  });

  test("removes the exported ref and is idempotent", async () => {
    const f = fresh();
    const ws = await f.create();
    await f.driver.destroy(ws);
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
    await f.driver.destroy(ws);
  });

  test("reports a branch ref that survives deletion", async () => {
    const f = fresh();
    const ws = await f.create();
    const lock = `${join(mirror, "refs", "heads", ws.branch)}.lock`;
    await writeFile(lock, ""); // jj cannot delete the ref while git's lock file exists
    try {
      await expect(f.driver.destroy(ws)).rejects.toThrow(/exported ref .* is [0-9a-f]{40}, expected absent/u);
    } finally {
      await rm(lock, { force: true });
    }
    await f.driver.destroy(ws);
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
  });
});

describe.skipIf(!!unsupported)("jj driver: identity", () => {
  test("jj uses the user's identity, caller env is passed, worker secrets do not leak", async () => {
    const f = fresh();
    const ws = await f.create();
    process.env.NIRVANA_TEST_SECRET = "do-not-leak";
    try {
      const who = await run(["jj", "--no-pager", "log", "--no-graph", "-r", "@", "-T", "author.email()"], ws.path);
      expect(who.stdout.trim()).toBe("t@t");
      const r = await run([process.execPath, "-e", "console.log(JSON.stringify(process.env))"], ws.path, safeEnv({ EXTRA_VAR: "ok" }));
      const env: NodeJS.ProcessEnv = JSON.parse(r.stdout);
      expect(env).toHaveProperty("EXTRA_VAR", "ok");
      expect(env).not.toHaveProperty("NIRVANA_TEST_SECRET");
      expect((await run(["git", "status", "--porcelain"], ws.path)).code).toBe(0);
    } finally {
      delete process.env.NIRVANA_TEST_SECRET;
    }
  });

  test("refuses handles that belong to the other driver", async () => {
    const f = fresh();
    const alien: Workspace = {
      driver: "worktree",
      executionId: brand("x"),
      path: "/tmp/x",
      branch: brand("agent/x"),
      repoPath: mirror,
      baseSha: brand("0".repeat(40)),
    };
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
    await f.driver.checkpoint(ws);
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
      await f.driver.destroy(winner);
    }
  }, 30_000);

  test("fix 3: checkpoint does not publish an intermediate commit while a rebase is in progress", async () => {
    const f = fresh();
    const ws = await f.create();
    await git(ws.path, "checkout", "-q", "--detach");
    await commitFile(ws, "a.txt", "A");
    await commitFile(ws, "b.txt", "B");
    await git(ws.path, "-c", "sequence.editor=sed -i.bak s/^pick/edit/", "rebase", "-i", "HEAD~2");
    await f.driver.checkpoint(ws);
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(ws.baseSha);
    await git(ws.path, "rebase", "--abort");
    expect(await ref(mirror, `refs/heads/${ws.branch}`)).toBe(ws.baseSha);
  });

  test("deletes the private branch after plain git moved it", async () => {
    const f = fresh();
    const ws = await f.create();
    const moved = await git(mirror, "commit-tree", "-p", ws.baseSha, "-m", "moved", `${ws.baseSha}^{tree}`);
    await git(mirror, "update-ref", `refs/heads/${ws.branch}`, moved);
    await git(mirror, "update-ref", `refs/heads/keeper-${f.id}`, moved);
    await f.driver.destroy(ws);
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
    expect(await ref(mirror, `refs/heads/keeper-${f.id}`)).toBe(moved);
  });

  test("fix 5: a hub lock held by a live initializer is not reclaimed as stale", async () => {
    const f = fresh({ lockStaleMs: 300 });
    const script = join(import.meta.dir, "fixtures", "create-one.ts");
    const holding = Promise.withResolvers<null>();
    const child = Bun.spawn([process.execPath, script, f.root, mirror, `${f.id}-c`, "300"], {
      cwd: home.dir,
      env: safeEnv(),
      stdout: "pipe",
      ipc: () => holding.resolve(null),
    });
    await holding.promise;
    const lock = `${jjHubPath(f.root, mirror)}.lock`;
    let inits = 0;
    const waiting = Promise.withResolvers<string>();
    const mine = createJjDriver({
      root: f.root,
      lockStaleMs: 300,
      beforeHubInit: () => void inits++,
      onLockWait: waiting.resolve,
    });
    const pending = mine.create({ executionId: brand(`${f.id}-m`), repoPath: mirror, baseRef: "main" });
    expect(await waiting.promise).toBe(lock);
    const { mtimeMs: heldSince } = await stat(lock);
    // The child keeps the lock fresh for five times as long as one may stay untouched. Each touch is an event.
    for await (const _ of watch(join(f.root, ".hub"))) {
      const refreshed = await stat(lock).catch(() => null);
      if (!refreshed || refreshed.mtimeMs - heldSince >= 1500) break;
    }
    child.send("go");
    const ws = (await pending) as JjWorkspace;
    const stdout = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(inits).toBe(0); // the child's init was respected; we never initialized a second hub
    expect(ws.hubPath).toBe(JSON.parse(stdout).hubPath);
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
  test("discards a workspace with a conflicted bookmark", async () => {
    const { f, ws } = await conflictedBookmark();
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
    expect(await refExists(mirror, `refs/heads/${ws.branch}`)).toBe(false);
  }, 30_000);

  test("checkpoint detects a bookmark conflicted between a deletion and a commit", async () => {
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
    await f.driver.destroy(ws);
    expect(existsSync(ws.path)).toBe(false);
  });
});
