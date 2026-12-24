/**
 * Shared helpers for the opt-in real-model integration tests (not a test file: bun only collects *.test.ts).
 * Opt in with NIRVANA_INTEGRATION=1; see packages/agents/README.md.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, run, safeEnv, type Workspace, type WorkspaceDriver } from "@nirvana/workspace";
import { brand } from "../helpers.ts";
import type { AgentEvent } from "../../src/index.ts";

export const INTEGRATION = process.env.NIRVANA_INTEGRATION === "1";
/** Several minutes: real models, plus a deliberate 8-25s sleep in the kill tests. */
export const TEST_TIMEOUT_MS = 6 * 60_000;

/** Fail (never skip) when a test was opted into but the Claude credential is missing. */
export function requireClaudeCredentials(): void {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return;
  if (existsSync(join(homedir(), ".claude", ".credentials.json"))) return;
  throw new Error(
    "NIRVANA_INTEGRATION=1 but no Claude credential: set CLAUDE_CODE_OAUTH_TOKEN (e.g. from `claude setup-token`) " +
      "or log in with `claude` so ~/.claude/.credentials.json exists. Refusing to pass without testing anything.",
  );
}

/** Fail (never skip) when a test was opted into but Pi has no auth file. */
export function requirePiCredentials(): void {
  const f = join(homedir(), ".pi", "agent", "auth.json");
  if (existsSync(f)) return;
  throw new Error(
    `NIRVANA_INTEGRATION=1 but ${f} does not exist: log in with the Pi CLI (/login) first. Refusing to pass without testing anything.`,
  );
}

export interface Sandbox {
  root: string;
  repo: string;
  driver: WorkspaceDriver;
  mk(executionId: string): Promise<Workspace>;
  /** Kill leftover processes (cwd inside root, or registered children) and delete the temp dir. */
  cleanup(): Promise<void>;
  /** Register a spawned process so cleanup kills it and its descendants even if a test failed midway. */
  track(proc: { pid: number; kill(sig?: number | NodeJS.Signals): void }): void;
}

/** Repo-local scratch space (gitignored): agent sandboxes allow writes under the checkout, not under /tmp. */
const SCRATCH = join(import.meta.dir, "..", "..", "..", "..", ".tmp");

/** A temp git repo with one commit and a worktree driver rooted next to it. */
export async function makeSandbox(prefix: string): Promise<Sandbox> {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(join(SCRATCH, `${prefix}-`));
  const repo = join(root, "repo");
  const env = safeEnv({
    GIT_AUTHOR_NAME: "it",
    GIT_AUTHOR_EMAIL: "it@example.invalid",
    GIT_COMMITTER_NAME: "it",
    GIT_COMMITTER_EMAIL: "it@example.invalid",
  });
  for (const argv of [["git", "init", "-q", "-b", "main", repo]]) {
    const r = await run(argv, root, env);
    if (r.code !== 0) throw new Error(`${argv.join(" ")} failed: ${r.stderr}`);
  }
  await Bun.write(join(repo, "README.md"), "# integration\n");
  for (const argv of [
    ["git", "add", "."],
    ["git", "commit", "-qm", "init"],
  ]) {
    const r = await run(argv, repo, env);
    if (r.code !== 0) throw new Error(`${argv.join(" ")} failed: ${r.stderr}`);
  }
  const driver = createWorktreeDriver({ root: join(root, "wt") });
  const tracked: Array<{ pid: number; kill(sig?: number | NodeJS.Signals): void }> = [];
  return {
    root,
    repo,
    driver,
    mk: (executionId) => driver.create({ executionId: brand(executionId), repoPath: repo, baseRef: "main" }),
    track: (p) => void tracked.push(p),
    async cleanup() {
      const known = new Set<number>();
      for (const p of tracked) for (const d of await descendantsOf(p.pid)) known.add(d);
      for (const p of tracked) {
        try {
          p.kill("SIGKILL");
        } catch {
          /* gone */
        }
      }
      for (const o of await liveProcs(root, known)) {
        try {
          process.kill(o.pid, "SIGKILL");
        } catch {
          /* gone */
        }
      }
      await rm(root, { recursive: true, force: true });
    },
  };
}

/** Pids (other than ours) that are alive and either have their cwd inside `dir` or are in `known`. */
export async function liveProcs(dir: string, known: Set<number>) {
  const found: { pid: number; cmd: string }[] = [];
  for (const p of await readdir("/proc")) {
    if (!/^\d+$/u.test(p) || +p === process.pid) continue;
    try {
      let inside = known.has(+p);
      if (!inside) {
        const cwd = await readlink(`/proc/${p}/cwd`);
        inside = cwd === dir || cwd.startsWith(`${dir}/`);
      }
      if (!inside) continue;
      const stat = await readFile(`/proc/${p}/stat`, "utf8");
      if (stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z") continue; // zombie: already dead
      const cmd = (await readFile(`/proc/${p}/cmdline`, "utf8")).replace(/\0/gu, " ").trim();
      found.push({ pid: +p, cmd: cmd.slice(0, 100) });
    } catch {
      /* gone or not ours */
    }
  }
  return found;
}

/** `root` and all its descendants right now (call before killing root: afterwards orphans are reparented). */
export async function descendantsOf(root: number): Promise<Set<number>> {
  const parent = new Map<number, number>();
  for (const p of await readdir("/proc")) {
    if (!/^\d+$/u.test(p)) continue;
    try {
      const stat = await readFile(`/proc/${p}/stat`, "utf8");
      parent.set(+p, Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
    } catch {
      /* gone */
    }
  }
  const out = new Set([root]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid, ppid] of parent)
      if (out.has(ppid) && !out.has(pid)) {
        out.add(pid);
        grew = true;
      }
  }
  return out;
}

/**
 * Kill everything left of a killed run (cwd in the worktree, or descended from the killed child), re-scan, and
 * return the survivors. `orphaned` says whether anything was left to kill (informational: the test logs it).
 */
export async function reapAndVerify(dir: string, known: Set<number>) {
  await Bun.sleep(1500);
  const left = await liveProcs(dir, known);
  for (const o of left) {
    try {
      process.kill(o.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  if (left.length) await Bun.sleep(500);
  const survivors = await liveProcs(dir, known);
  return { orphaned: left.length > 0, left, survivors };
}

export interface ChildOutcome {
  events: AgentEvent[];
  /** The child and its descendants at the moment of the kill. */
  killedTree: Set<number>;
  /** The signal that ended the child, as reported by the OS. */
  exitSignal: NodeJS.Signals | number | null;
}

/**
 * Run child.ts and read its events, one JSON line each. With `killAfterToolCallMs`, SIGKILL it that long after its first
 * tool call. Keeps reading until the pipe closes, so an event that arrives after the kill is seen.
 */
export async function runChild(sandbox: Sandbox, args: object, opts: { killAfterToolCallMs?: number } = {}): Promise<ChildOutcome> {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "child.ts"), JSON.stringify(args)], {
    env: safeEnv(process.env.CLAUDE_CODE_OAUTH_TOKEN ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN } : {}),
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  });
  sandbox.track(proc);
  const events: AgentEvent[] = [];
  let killedTree = new Set<number>();
  let killScheduled = false;
  let rest = "";
  for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const event: AgentEvent = JSON.parse(line);
      events.push(event);
      if (opts.killAfterToolCallMs === undefined || killScheduled || event.type !== "tool_call") continue;
      killScheduled = true;
      setTimeout(async () => {
        killedTree = await descendantsOf(proc.pid);
        proc.kill("SIGKILL");
      }, opts.killAfterToolCallMs);
    }
  }
  await proc.exited;
  return { events, killedTree, exitSignal: proc.signalCode };
}
