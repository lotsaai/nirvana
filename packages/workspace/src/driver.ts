import { run, safeEnv } from "./exec.ts";
import { git } from "./common.ts";
import { createJjDriver, type JjDriverOptions } from "./jj.ts";
import { createWorktreeDriver } from "./worktree.ts";
import type { CreateWorkspaceOptions, DestroyWorkspaceOptions, ExecOptions, Workspace, WorkspaceDriver } from "./types.ts";

export type Version = [major: number, minor: number, patch: number];

/** Oldest tools the jj driver supports. Tested with jj 0.48.0 and git 2.47.3. */
export const MIN_JJ: Version = [0, 46, 0]; // `jj workspace add --colocate`
export const MIN_GIT: Version = [2, 42, 0]; // colocated add uses `git worktree add --orphan`

export interface ToolVersions {
  /** null: the tool is missing or its version could not be read. */
  jj: Version | null;
  git: Version | null;
}

export function parseVersion(output: string): Version | null {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?/u.exec(output);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3] ?? 0)] : null;
}

export function versionAtLeast(v: Version | null, min: Version): boolean {
  if (!v) return false;
  const [major, minor, patch] = v;
  const [minMajor, minMinor, minPatch] = min;
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

const fmt = (v: Version | null) => (v ? v.join(".") : "missing");

/** Why the jj driver cannot be used with these tools, or undefined when it can. */
export function jjUnsupportedReason(t: ToolVersions): string | undefined {
  if (!versionAtLeast(t.jj, MIN_JJ)) return `jj ${fmt(t.jj)} found, need >= ${MIN_JJ.join(".")}`;
  if (!versionAtLeast(t.git, MIN_GIT)) return `git ${fmt(t.git)} found, need >= ${MIN_GIT.join(".")}`;
  return undefined;
}

/** Read the installed jj and git versions. Never throws: a missing binary is `null`. */
export async function probeTools(env: Record<string, string> = safeEnv()): Promise<ToolVersions> {
  const version = async (argv: string[]): Promise<Version | null> => {
    try {
      const r = await run(argv, process.cwd(), env, { timeoutMs: 10_000 });
      return r.code === 0 && !r.timedOut ? parseVersion(r.stdout) : null;
    } catch {
      return null; // spawn failure: not installed
    }
  };
  const [jj, git] = await Promise.all([version(["jj", "--version"]), version(["git", "--version"])]);
  return { jj, git };
}

export interface WorkspaceDriverOptions extends JjDriverOptions {
  /**
   * "auto" (default): jj when jj and git are new enough and the repo is a bare mirror, else git worktree.
   * "jj" / "worktree": explicit choice, honored as is. "jj" with unsupported tools throws instead of falling back.
   */
  prefer?: "auto" | "jj" | "worktree";
  /** Test seam: replaces the version probe (result is cached per driver). */
  probe?: () => Promise<ToolVersions>;
}

/** The default driver: jj-first, git worktree as the fallback, routing destroy/exec/checkpoint by `ws.driver`. */
export function createWorkspaceDriver(opts: WorkspaceDriverOptions): WorkspaceDriver {
  const wt = createWorktreeDriver(opts);
  const jjDriver = createJjDriver(opts);
  const prefer = opts.prefer ?? "auto";
  let tools: Promise<ToolVersions> | undefined;
  const probed = () => (tools ??= (opts.probe ?? probeTools)());

  const isBare = async (repoPath: string) => {
    const r = await git(["rev-parse", "--is-bare-repository"], repoPath).catch(() => undefined);
    return r?.code === 0 && r.stdout.trim() === "true";
  };

  async function choose(repoPath: string): Promise<WorkspaceDriver> {
    if (prefer === "worktree") return wt;
    const reason = jjUnsupportedReason(await probed());
    if (prefer === "jj") {
      if (reason) throw new Error(`jj driver requested but unavailable: ${reason}`);
      return jjDriver;
    }
    return !reason && (await isBare(repoPath)) ? jjDriver : wt;
  }

  const route = (ws: Workspace) => (ws.driver === "jj" ? jjDriver : wt);

  return {
    async create(o: CreateWorkspaceOptions) {
      return (await choose(o.repoPath)).create(o);
    },
    destroy: (ws: Workspace, d?: DestroyWorkspaceOptions) => route(ws).destroy(ws, d),
    checkpoint: (ws: Workspace) => route(ws).checkpoint(ws),
    exec: (ws: Workspace, argv: string[], env?: Record<string, string>, e?: ExecOptions) => route(ws).exec(ws, argv, env, e),
  };
}
