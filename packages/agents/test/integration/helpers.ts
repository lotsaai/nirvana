/**
 * Shared helpers for the opt-in real-model integration tests (not a test file: bun only collects *.test.ts).
 * Opt in with NIRVANA_INTEGRATION=1; see packages/agents/README.md.
 */
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createWorktreeDriver, run, safeEnv, type Workspace, type WorkspaceDriver } from "@nirvana/workspace";
import type { AgentEventEnvelope, ResultEnvelope } from "../../src/types.ts";
import { must } from "../helpers.ts";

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
  /**
   * HOME, TMPDIR (and, for Claude, CLAUDE_CONFIG_DIR) inside `root`, so the agent CLI writes nothing to the real ~/.claude,
   * ~/.pi or /tmp. Pass it as the session's env (safeEnv(agentEnv) for a child process). `root` is removed by cleanup().
   */
  agentEnv: Record<string, string>;
  driver: WorkspaceDriver;
  mk(taskId: string): Promise<Workspace>;
  /** Kill leftover processes (cwd inside root, or registered children) and delete the temp dir. */
  cleanup(): Promise<void>;
  /** Register a spawned process so cleanup kills it and its descendants even if a test failed midway. */
  track(proc: { pid: number; kill(sig?: number | NodeJS.Signals): void }): void;
}

/**
 * A HOME and TMPDIR for the agent inside `root`: a git identity plus only the login the CLI needs, symlinked (never
 * copied) so a token refresh is written back to the real login. Claude: CLAUDE_CODE_OAUTH_TOKEN comes from the env,
 * else a link to ~/.claude/.credentials.json. Pi: a link to ~/.pi/agent/auth.json.
 */
async function makeAgentEnv(root: string, runner: "claude" | "pi"): Promise<Record<string, string>> {
  const home = join(root, "home");
  const tmp = join(root, "tmp");
  await mkdir(tmp, { recursive: true });
  await mkdir(home, { recursive: true });
  await writeFile(join(home, ".gitconfig"), "[user]\n\tname = it\n\temail = it@example.invalid\n[commit]\n\tgpgsign = false\n");
  const env: Record<string, string> = { HOME: home, TMPDIR: tmp };
  if (runner === "pi") {
    await mkdir(join(home, ".pi", "agent"), { recursive: true });
    await symlink(join(homedir(), ".pi", "agent", "auth.json"), join(home, ".pi", "agent", "auth.json"));
  } else {
    env.CLAUDE_CONFIG_DIR = join(home, ".claude");
    await mkdir(env.CLAUDE_CONFIG_DIR, { recursive: true });
    if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) {
      await symlink(join(homedir(), ".claude", ".credentials.json"), join(env.CLAUDE_CONFIG_DIR, ".credentials.json"));
    }
  }
  return env;
}

/** A temp git repo with one commit and a worktree driver rooted next to it. Call before changing process.env.HOME. */
export async function makeSandbox(prefix: string, runner: "claude" | "pi"): Promise<Sandbox> {
  const root = await mkdtemp(join(tmpdir(), `${prefix}-`));
  const repo = join(root, "repo");
  let agentEnv: Record<string, string>;
  try {
    agentEnv = await makeAgentEnv(root, runner);
  } catch (e) {
    await rm(root, { recursive: true, force: true });
    throw e;
  }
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
    agentEnv,
    driver,
    mk: (taskId) => driver.create({ taskId, repoPath: repo, baseRef: "main" }),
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
      parent.set(+p, +must(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1], `the parent pid in /proc/${p}/stat`));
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

/** What a child reports about itself besides its envelopes and result. */
export interface ChildInfo {
  env?: { hasClaudeToken: boolean };
}

/** One JSON line of a child's stdout. */
interface ChildMessage extends ChildInfo {
  envelope?: AgentEventEnvelope;
  result?: ResultEnvelope;
}

export interface ChildOutcome {
  events: AgentEventEnvelope[];
  result?: ResultEnvelope;
  /** Extra JSON messages the child printed (anything that is not an envelope/result). */
  info: ChildInfo[];
  killSent: boolean;
  /** The child and its descendants at the moment of the kill. */
  killedTree: Set<number>;
  exitCode: number | null;
  /** The signal that ended the child, as reported by the OS. */
  exitSignal: NodeJS.Signals | number | null;
}

/**
 * Run `bun <script> <base64 json args>` and read its JSON-lines stdout ({envelope}|{result}|other info).
 * With `killAfterToolCallMs`, SIGKILL the child that long after its first tool_call event. Keeps reading until
 * the pipe closes, so output arriving after the kill (a settled event would mean it was not interrupted) is seen.
 */
export async function runChild(
  sandbox: Sandbox,
  script: string,
  args: object,
  env: Record<string, string | undefined>,
  opts: { killAfterToolCallMs?: number } = {},
): Promise<ChildOutcome> {
  const proc = Bun.spawn([process.execPath, script, Buffer.from(JSON.stringify(args)).toString("base64")], {
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "inherit",
    stdin: "ignore",
  });
  sandbox.track(proc);
  const out: ChildOutcome = { events: [], info: [], killSent: false, killedTree: new Set(), exitCode: null, exitSignal: null };
  let killScheduled = false;
  const decoder = new TextDecoder();
  let buf = "";
  const handleLine = (line: string) => {
    if (!line.trim()) return;
    let msg: ChildMessage;
    try {
      msg = JSON.parse(line);
    } catch {
      console.log("  [child stdout]", line);
      return;
    }
    if (msg.envelope) {
      out.events.push(msg.envelope);
      if (opts.killAfterToolCallMs !== undefined && !killScheduled && msg.envelope.event.type === "tool_call") {
        killScheduled = true;
        setTimeout(async () => {
          out.killedTree = await descendantsOf(proc.pid);
          out.killSent = true;
          proc.kill("SIGKILL");
        }, opts.killAfterToolCallMs);
      }
    } else if (msg.result) out.result = msg.result;
    else out.info.push(msg);
  };
  for await (const chunk of proc.stdout) {
    buf += decoder.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      handleLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
  handleLine(buf);
  out.exitCode = await proc.exited;
  out.exitSignal = proc.signalCode;
  return out;
}

export function decodeArgs<T>(raw: string): T {
  return JSON.parse(Buffer.from(raw, "base64").toString("utf8")) as T;
}
