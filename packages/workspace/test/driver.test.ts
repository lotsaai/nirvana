import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  defaultDriver,
  createWorkspaceDriver,
  jjUnsupportedReason,
  MIN_GIT,
  MIN_JJ,
  parseVersion,
  probeTools,
  safeEnv,
  versionAtLeast,
  type ToolVersions,
  run,
} from "../src/index.ts";
import { brand, isolateHome, makeRepos, must } from "./helpers.ts";

let home: Awaited<ReturnType<typeof isolateHome>>;
let seed: string;
let mirror: string;
let counter = 0;
const real = await probeTools();
const realSupported = !jjUnsupportedReason(real);

beforeAll(async () => {
  home = await isolateHome();
  ({ seed, mirror } = await makeRepos(home.dir));
});
afterAll(async () => home.restore());

const root = () => join(home.dir, "ws", `d${++counter}`);
const T = (jj: string | null, git: string | null): ToolVersions => ({
  jj: jj ? parseVersion(jj) : null,
  git: git ? parseVersion(git) : null,
});

describe("version probe (triage 7, amendment 4)", () => {
  test("parses the real tools' output", () => {
    expect(parseVersion("jj 0.48.0-7c41378fabc3603d72c4b77fc3ab77cc0aab1412")).toEqual([0, 48, 0]);
    expect(parseVersion("git version 2.47.3")).toEqual([2, 47, 3]);
    expect(parseVersion("git version 2.39.5 (Apple Git-154)")).toEqual([2, 39, 5]);
    expect(parseVersion("garbage")).toBeNull();
  });

  test("compares versions numerically, not as strings", () => {
    expect(versionAtLeast([0, 46, 0], MIN_JJ)).toBe(true);
    expect(versionAtLeast([0, 45, 9], MIN_JJ)).toBe(false);
    expect(versionAtLeast([0, 100, 0], MIN_JJ)).toBe(true);
    expect(versionAtLeast([1, 0, 0], MIN_JJ)).toBe(true);
    expect(versionAtLeast([2, 41, 9], MIN_GIT)).toBe(false);
    expect(versionAtLeast([2, 42, 0], MIN_GIT)).toBe(true);
    expect(versionAtLeast(null, MIN_GIT)).toBe(false);
  });

  test("reasons: jj too old, jj missing, git too old, all fine", () => {
    expect(jjUnsupportedReason(T("jj 0.45.0", "git version 2.47.3"))).toMatch(/jj 0\.45\.0 found, need >= 0\.46/u);
    expect(jjUnsupportedReason(T(null, "git version 2.47.3"))).toMatch(/jj missing/u);
    expect(jjUnsupportedReason(T("jj 0.48.0", "git version 2.41.0"))).toMatch(/git 2\.41\.0 found, need >= 2\.42/u);
    expect(jjUnsupportedReason(T("jj 0.48.0", "git version 2.47.3"))).toBeUndefined();
  });

  test("probeTools reads fake binaries on PATH and reports a missing one as null", async () => {
    const bin = join(home.dir, `bin-${++counter}`);
    await mkdir(bin, { recursive: true });
    const fake = async (dir: string, name: string, line: string) => {
      if (process.platform === "win32") {
        await writeFile(join(dir, `${name}.cmd`), `@echo ${line}\r\n`);
      } else {
        const script = join(dir, name);
        await writeFile(script, `#!/bin/sh\necho '${line}'\n`, { mode: 0o755 });
      }
    };
    await fake(bin, "jj", "jj 0.45.2-deadbeef");
    await fake(bin, "git", "git version 2.47.3");
    const old = await probeTools(safeEnv({ PATH: bin }));
    expect(old).toEqual({ jj: [0, 45, 2], git: [2, 47, 3] });
    expect(jjUnsupportedReason(old)).toBeDefined();

    const noJj = join(home.dir, `bin-${++counter}`);
    await mkdir(noJj, { recursive: true });
    await fake(noJj, "git", "git version 2.47.3");
    expect(await probeTools(safeEnv({ PATH: noJj }))).toEqual({ jj: null, git: [2, 47, 3] });
  });
});

describe("driver selection", () => {
  const create = (d: ReturnType<typeof createWorkspaceDriver>, repoPath = mirror) =>
    d.create({ executionId: brand(`s${++counter}`), repoPath, baseRef: "main" });

  test.each([
    ["jj < 0.46", T("jj 0.45.2", "git version 2.47.3")],
    ["Git < 2.42", T("jj 0.48.0", "git version 2.41.0")],
    ["jj missing", T(null, "git version 2.47.3")],
  ] as const)(
    "uses a worktree with %s",
    async (_, tools) => {
      const d = createWorkspaceDriver({ root: root(), probe: async () => tools });
      const ws = await create(d);
      expect(ws.driver).toBe("worktree");
      await d.destroy(ws);
    },
    15_000,
  );

  test("falls back when the real PATH has no jj (stub PATH through the real probe)", async () => {
    const bin = join(home.dir, `bin-${++counter}`);
    await mkdir(bin, { recursive: true });
    const gitPath = must(Bun.which("git"), "git on PATH");
    if (process.platform === "win32") {
      await writeFile(join(bin, "git.cmd"), `@"${gitPath}" %*\r\n`);
    } else {
      await symlink(gitPath, join(bin, "git"));
    }
    const d = createWorkspaceDriver({ root: root(), probe: () => probeTools(safeEnv({ PATH: bin })) });
    const ws = await create(d);
    expect(ws.driver).toBe("worktree");
    await d.destroy(ws);
  });

  test("uses a plain git worktree for a repo that is not a mirror (plan D1)", async () => {
    const d = createWorkspaceDriver({ root: root(), probe: async () => T("jj 0.48.0", "git version 2.47.3") });
    const ws = await create(d, seed);
    expect(ws.driver).toBe("worktree");
    await d.destroy(ws);
  });

  test.skipIf(!realSupported)(
    "uses jj for a bare mirror with supported tools (real probe)",
    async () => {
      const d = createWorkspaceDriver({ root: root() });
      const ws = await create(d);
      expect(ws.driver).toBe("jj");
      await d.destroy(ws);
    },
    15_000,
  );

  test("falls back for a mirror that jj cannot read", async () => {
    const probe = async () => T("jj 0.48.0", "git version 2.47.3");
    for (const format of ["--object-format=sha256", "--ref-format=reftable"]) {
      const repo = join(home.dir, `${format}.git`);
      if ((await run(["git", "init", "-q", "--bare", format, "--", repo], home.dir)).code !== 0) continue; // a git without it
      expect(await defaultDriver(repo, probe)).toBe("worktree");
    }
    expect(await defaultDriver(mirror, probe)).toBe("jj");
  });

  test("explicit prefer: worktree is honored even when jj is available", async () => {
    const d = createWorkspaceDriver({ root: root(), prefer: "worktree", probe: async () => T("jj 0.48.0", "git version 2.47.3") });
    const ws = await create(d);
    expect(ws.driver).toBe("worktree");
    await d.destroy(ws);
  });

  test("explicit prefer: jj never silently falls back: it throws when jj is unusable or the repo is not a mirror", async () => {
    const old = createWorkspaceDriver({ root: root(), prefer: "jj", probe: async () => T("jj 0.45.0", "git version 2.47.3") });
    await expect(create(old)).rejects.toThrow(/jj driver requested but unavailable: jj 0\.45\.0 found/u);
    const nonBare = createWorkspaceDriver({ root: root(), prefer: "jj", probe: async () => T("jj 0.48.0", "git version 2.47.3") });
    await expect(create(nonBare, seed)).rejects.toThrow(/bare mirror/u);
  });

  test.skipIf(!realSupported)(
    "destroy and checkpoint route on the handle's own driver, whatever the dispatcher prefers",
    async () => {
      const r = root();
      const auto = createWorkspaceDriver({ root: r });
      const jjWs = await create(auto);
      const wtOnly = createWorkspaceDriver({ root: r, prefer: "worktree" });
      const wtWs = await create(wtOnly);
      expect([jjWs.driver, wtWs.driver]).toEqual(["jj", "worktree"]);
      for (const [d, ws] of [
        [wtOnly, jjWs],
        [auto, wtWs],
      ] as const) {
        expect((await run(["git", "rev-parse", "--abbrev-ref", "HEAD"], ws.path)).stdout.trim()).toBe(ws.branch);
        await d.checkpoint(ws);
        await d.destroy(ws);
      }
    },
    15_000,
  );
});
