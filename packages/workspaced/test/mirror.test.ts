import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { isAbsolute, join, relative } from "node:path";
import { withRepoLock } from "@nirvana/workspace";
import { ensureMirror, fetchMirror, MIRROR_REFSPECS, mirrorPath, normalizeRepo, resolveBase } from "../src/index.ts";
import { git, isolateHome, makeUpstream, noGit, refs, type Upstream } from "./helpers.ts";

setDefaultTimeout(60_000);

let home: Awaited<ReturnType<typeof isolateHome>>;
let up: Upstream;
let data: string;
let mirror: string;

beforeAll(async () => {
  if (noGit) return;
  home = await isolateHome();
  up = await makeUpstream(home.dir);
  data = join(home.dir, "data");
  mirror = await ensureMirror(data, up.bare);
  await fetchMirror(mirror);
});
afterAll(async () => home?.restore());

describe.skipIf(!!noGit)("mirror and fetch", () => {
  test("the mirror lives at <root>/<sha256(repo)[:16]>.git and ensureMirror is idempotent", async () => {
    expect(mirror).toBe(mirrorPath(data, up.bare));
    expect(mirror).toMatch(new RegExp(`^${data}/[0-9a-f]{16}\\.git$`, "u"));
    expect(await ensureMirror(data, up.bare)).toBe(mirror);
    const specs = (await git(mirror, "config", "--get-all", "remote.origin.fetch")).split("\n");
    expect(specs).toEqual(["+refs/heads/*:refs/heads/*", "^refs/heads/agent", "^refs/heads/agent/*", "+refs/tags/*:refs/tags/*"]);
    expect(await git(mirror, "rev-parse", "--is-bare-repository")).toBe("true");
  });

  test("#12: upstream branches `agent` and `agent/*` are not mirrored, so agent/<task-id> is creatable", async () => {
    expect(await refs(mirror, "refs/heads")).toEqual(["refs/heads/feature/x", "refs/heads/main"]);
    expect(await refs(mirror, "refs/tags")).toEqual(["refs/tags/light", "refs/tags/v2"]);
    // with a branch `agent` present this would fail ("cannot lock ref ... 'refs/heads/agent' exists")
    await git(mirror, "update-ref", "refs/heads/agent/t1", up.c1);
    await git(mirror, "update-ref", "-d", "refs/heads/agent/t1");
  });

  test("#12: upstream agent/* branches are not mirrored either", async () => {
    const other = await makeUpstream(home.dir, "up2", "agent/old");
    const m2 = await ensureMirror(data, other.bare);
    await fetchMirror(m2);
    expect(await refs(m2, "refs/heads")).toEqual(["refs/heads/feature/x", "refs/heads/main"]);
  });

  test("fetch prunes what upstream deleted but keeps agent/* and refs/jj/* (a live workspace's refs)", async () => {
    await git(up.seed, "branch", "doomed");
    await git(up.seed, "push", "-q", up.bare, "doomed");
    await git(up.seed, "tag", "doomed-tag");
    await git(up.seed, "push", "-q", up.bare, "doomed-tag");
    await fetchMirror(mirror);
    expect(await refs(mirror, "refs/heads/doomed", "refs/tags/doomed-tag")).toHaveLength(2);

    await git(mirror, "update-ref", "refs/heads/agent/live", up.c1);
    await git(mirror, "update-ref", "refs/jj/keep/abc", up.c2);
    await git(up.seed, "push", "-q", up.bare, ":doomed", ":refs/tags/doomed-tag");
    await fetchMirror(mirror);
    expect(await refs(mirror, "refs/heads/doomed", "refs/tags/doomed-tag")).toEqual([]);
    expect(await refs(mirror, "refs/heads/agent", "refs/jj")).toEqual(["refs/heads/agent/live", "refs/jj/keep/abc"]);
    await git(mirror, "update-ref", "-d", "refs/heads/agent/live");
    await git(mirror, "update-ref", "-d", "refs/jj/keep/abc");
  });

  test("a moved upstream branch and a force-moved tag are followed", async () => {
    await git(up.seed, "checkout", "-q", "-b", "mover", up.c1);
    await git(up.seed, "push", "-q", up.bare, "mover");
    await fetchMirror(mirror);
    expect(await git(mirror, "rev-parse", "refs/heads/mover")).toBe(up.c1);
    await git(up.seed, "push", "-q", "--force", up.bare, `${up.c2}:refs/heads/mover`);
    await fetchMirror(mirror);
    expect(await git(mirror, "rev-parse", "refs/heads/mover")).toBe(up.c2);
    await git(up.seed, "push", "-q", up.bare, ":mover");
    await git(up.seed, "checkout", "-q", "main");
    await fetchMirror(mirror);
  });

  test("fetch waits for the per-repo lock that destroy({deleteBranch}) takes", async () => {
    await git(up.seed, "branch", "late");
    await git(up.seed, "push", "-q", up.bare, "late");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withRepoLock(mirror, async () => {
      entered();
      await held;
    });
    await inside;
    let done = false;
    const fetching = fetchMirror(mirror).then(() => (done = true));
    // Bounded negative wait: it can only fail if the fetch ignores the lock (then it finishes well within this).
    await Bun.sleep(300);
    expect(done).toBe(false);
    expect(await refs(mirror, "refs/heads/late")).toEqual([]);
    release();
    await holder;
    await fetching;
    expect(await refs(mirror, "refs/heads/late")).toEqual(["refs/heads/late"]);
  });

  test("row 1: ensureMirror does not rewrite the refspecs outside the repo lock, and skips the rewrite when they are right", async () => {
    const d = join(home.dir, "data-row1");
    const m = await ensureMirror(d, up.bare);
    // correct config: no lock needed, so ensureMirror completes while the lock is held (positive wait)
    await withRepoLock(m, async () => {
      await ensureMirror(d, up.bare);
    });
    // broken config: the repair must wait for the lock, so a fetch holding it never sees a half-written config
    await git(m, "config", "--unset-all", "remote.origin.fetch");
    await git(m, "config", "--add", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inside = new Promise<void>((r) => (entered = r));
    const holder = withRepoLock(m, async () => {
      entered();
      await held;
    });
    await inside;
    const ensuring = ensureMirror(d, up.bare);
    // Bounded negative wait: fails only if the rewrite ignores the lock.
    await Bun.sleep(300);
    expect(await git(m, "config", "--get-all", "remote.origin.fetch")).toBe("+refs/heads/*:refs/heads/*");
    release();
    await holder;
    await ensuring;
    expect((await git(m, "config", "--get-all", "remote.origin.fetch")).split("\n")).toEqual(MIRROR_REFSPECS);
  });

  test("row 5: a relative local repository path is made absolute (git would resolve it against the mirror)", async () => {
    const d = join(home.dir, "data-row5");
    const rel = relative(process.cwd(), up.bare);
    expect(isAbsolute(rel)).toBe(false);
    const m = await ensureMirror(d, rel);
    expect(m).toBe(mirrorPath(d, up.bare)); // same mirror as the absolute spelling
    expect(await git(m, "config", "--get", "remote.origin.url")).toBe(up.bare);
    await fetchMirror(m);
    expect(await refs(m, "refs/heads/main")).toEqual(["refs/heads/main"]);
  });

  test("row 5: URLs and scp-style addresses are left alone", () => {
    for (const remote of [
      "https://example.invalid/r.git",
      "ssh://git@example.invalid/r.git",
      "git@example.invalid:o/r.git",
      "file:///x/y.git",
    ]) {
      expect(normalizeRepo(remote)).toBe(remote);
    }
    expect(normalizeRepo("/abs/r.git")).toBe("/abs/r.git");
    expect(normalizeRepo("./r.git")).toBe(join(process.cwd(), "r.git"));
    expect(normalizeRepo("dir/r.git")).toBe(join(process.cwd(), "dir/r.git"));
  });

  test("rejects repository strings that could be read as options", async () => {
    await expect(ensureMirror(data, "--upload-pack=x")).rejects.toThrow(/invalid repository/u);
    await expect(ensureMirror(data, "")).rejects.toThrow(/invalid repository/u);
  });
});

describe.skipIf(!!noGit)("#13 base ref resolution", () => {
  const ok = async (input: string) => (await resolveBase(mirror, input)).commit;

  test("branch, tag, full ref: short names expand to heads then tags; annotated tags peel to the commit", async () => {
    expect(await ok("main")).toBe(up.c2);
    expect(await ok("refs/heads/main")).toBe(up.c2);
    expect(await ok("feature/x")).toBe(up.c2);
    expect(await ok("light")).toBe(up.c1);
    expect(await ok("refs/tags/light")).toBe(up.c1);
    expect(up.tagObject).not.toBe(up.c2);
    expect(await ok("v2")).toBe(up.c2); // not the tag object
    expect(await ok("refs/tags/v2")).toBe(up.c2);
    expect(await resolveBase(mirror, "v2")).toEqual({ commit: up.c2, ref: "refs/tags/v2" });
  });

  test("a branch and a tag of one name: same commit is fine, different commits are ambiguous", async () => {
    await git(mirror, "update-ref", "refs/heads/dup", up.c1);
    await git(mirror, "update-ref", "refs/tags/dup", up.c1);
    expect(await ok("dup")).toBe(up.c1);
    await git(mirror, "update-ref", "refs/tags/dup", up.c2);
    await expect(resolveBase(mirror, "dup")).rejects.toThrow(/ambiguous/u);
    expect(await ok("refs/heads/dup")).toBe(up.c1);
    expect(await ok("refs/tags/dup")).toBe(up.c2);
    await git(mirror, "update-ref", "-d", "refs/heads/dup");
    await git(mirror, "update-ref", "-d", "refs/tags/dup");
  });

  test("raw commit id: full length and reachable from a branch or tag", async () => {
    expect(await ok(up.c1)).toBe(up.c1); // an older commit, reachable from main and the tag
    expect(await ok(up.c2)).toBe(up.c2);
    expect((await resolveBase(mirror, up.c1)).ref).toBeNull();
  });

  test("raw commit id reachable only from agent/* is rejected, and accepted again once a real ref holds it", async () => {
    const tree = await git(mirror, "rev-parse", `${up.c2}^{tree}`);
    const hidden = await git(mirror, "commit-tree", tree, "-p", up.c2, "-m", "only on an agent branch");
    await git(mirror, "update-ref", "refs/heads/agent/x", hidden);
    await expect(resolveBase(mirror, hidden)).rejects.toThrow(/not reachable from any branch or tag/u);
    await git(mirror, "update-ref", "-d", "refs/heads/agent/x");
    await git(mirror, "update-ref", "refs/heads/agent", hidden); // the exact `agent` ref is reserved too
    await expect(resolveBase(mirror, hidden)).rejects.toThrow(/not reachable/u);
    await git(mirror, "update-ref", "refs/tags/now-public", hidden);
    expect(await ok(hidden)).toBe(hidden);
    await git(mirror, "update-ref", "-d", "refs/tags/now-public");
    await git(mirror, "update-ref", "-d", "refs/heads/agent");
  });

  // Writes and deletes 30,000 refs (~3.4s locally); explicit timeout for slower runners.
  test("row 6: tens of thousands of agent refs do not truncate the reachability listing and reject a good base", async () => {
    // refs/heads/agent/* sorts before feature/x and main; > 1 MiB of them used to cut the listing before the real holders
    const lines = Array.from(
      { length: 30_000 },
      (_, i) => `create refs/heads/agent/bulk-${String(i).padStart(6, "0")}-${"x".repeat(30)} ${up.c2}`,
    );
    const proc = Bun.spawn(["git", "update-ref", "--stdin"], {
      cwd: mirror,
      stdin: new TextEncoder().encode(`${lines.join("\n")}\n`),
      stdout: "ignore",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
    try {
      expect(await ok(up.c1)).toBe(up.c1); // reachable from main/light too, but listed after every agent ref
    } finally {
      const del = lines.map((l) => l.replace(/^create (\S+) .*$/u, "delete $1"));
      const p2 = Bun.spawn(["git", "update-ref", "--stdin"], {
        cwd: mirror,
        stdin: new TextEncoder().encode(`${del.join("\n")}\n`),
        stdout: "ignore",
      });
      await p2.exited;
    }
  }, 30_000);

  test("short or upper-case commit ids, tag objects and unknown names are rejected", async () => {
    await expect(resolveBase(mirror, up.c2.slice(0, 12))).rejects.toThrow(/not found/u);
    await expect(resolveBase(mirror, up.c2.toUpperCase())).rejects.toThrow(/not found/u);
    await expect(resolveBase(mirror, up.tagObject)).rejects.toThrow(/not a commit/u);
    await expect(resolveBase(mirror, "nope")).rejects.toThrow(/not found/u);
    await expect(resolveBase(mirror, "0".repeat(40))).rejects.toThrow(/not a commit/u);
  });

  test("revision expressions and reserved or foreign refs are rejected before any lookup", async () => {
    await git(mirror, "update-ref", "refs/heads/agent/x", up.c1); // present in the mirror: still unusable
    await git(mirror, "update-ref", "refs/jj/keep/k", up.c1);
    await git(mirror, "update-ref", "refs/pull/1/head", up.c1);
    for (const bad of [
      "main~1",
      "main^",
      "main^{commit}",
      "main@{1}",
      "refs/heads/main~1",
      "HEAD",
      "FETCH_HEAD",
      "ORIG_HEAD",
      "refs/pull/1/head",
      "refs/jj/keep/k",
      "refs/heads/agent",
      "refs/heads/agent/x",
      "agent",
      "agent/x",
      "refs/remotes/origin/main",
      "-main",
      "--help",
      "a b",
      "a..b",
      "",
      "main:other",
      "ma*",
    ]) {
      await expect(resolveBase(mirror, bad), JSON.stringify(bad)).rejects.toThrow(/invalid base ref/u);
    }
    for (const r of ["refs/heads/agent/x", "refs/jj/keep/k", "refs/pull/1/head"]) await git(mirror, "update-ref", "-d", r);
  });
});
