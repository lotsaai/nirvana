/**
 * Shared helpers for the opt-in real-model integration tests (not a test file: bun only collects *.test.ts).
 * Opt in with NIRVANA_INTEGRATION=1; see packages/agents/README.md.
 */
import { mkdir, mkdtemp, readdir, readFile, readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { createWorkspaceDriver, runChecked, safeEnv, type Workspace } from "@nirvana/workspace";
import type { AcceptanceAdapter, ChildSpec } from "./adapter.ts";
import type { Probe } from "./child.ts";
import { brand } from "../helpers.ts";
import type { AgentEvent } from "../../src/index.ts";

export const INTEGRATION = process.env.NIRVANA_INTEGRATION === "1";
/** Whole case, including multiple sessions. Each child also has a progress deadline. */
export const TEST_TIMEOUT_MS = 6 * 60_000;

export interface Sandbox {
  adapter: AcceptanceAdapter;
  root: string;
  repo: string;
  mk(prefer?: Workspace["driver"], baseRef?: string): Promise<Workspace>;
  incoming(text: string): Promise<string>;
  /** Kill leftover processes (cwd inside root, or registered children) and delete the temp dir. */
  cleanup(): Promise<void>;
  /** Register a spawned process so cleanup kills it and its descendants even if a test failed midway. */
  track(proc: { pid: number; kill(sig?: number | NodeJS.Signals): void }): void;
}

/** Repo-local scratch space (gitignored): agent sandboxes allow writes under the checkout, not under /tmp. */
const SCRATCH = join(import.meta.dir, "..", "..", "..", "..", ".tmp");

/** A private mirror with an independent checkout for changes from another contributor. */
export async function makeSandbox(adapter: AcceptanceAdapter): Promise<Sandbox> {
  await mkdir(SCRATCH, { recursive: true });
  const root = await mkdtemp(join(SCRATCH, `${adapter.name}-it-`));
  const home = join(root, "home");
  const keys = [
    "HOME",
    "XDG_CONFIG_HOME",
    "XDG_CACHE_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "GIT_CONFIG_GLOBAL",
    "JJ_CONFIG",
    "CLAUDE_CONFIG_DIR",
    "PI_CODING_AGENT_DIR",
    "GH_CONFIG_DIR",
    "SSH_AUTH_SOCK",
  ];
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  await Bun.write(join(home, ".gitconfig"), "[user]\nname = it\nemail = it@example.invalid\n");
  await Bun.write(join(home, ".config/jj/config.toml"), '[user]\nname = "it"\nemail = "it@example.invalid"\n');
  for (const key of keys) delete process.env[key];
  process.env.HOME = home;
  const repo = join(root, "repo");
  const env = safeEnv();
  const source = join(root, "source");
  const git = (...args: string[]) => runChecked(["git", ...args], source, env);
  try {
    await runChecked(["git", "init", "-q", "-b", "main", source], root, env);
    await git("init", "-q", "--bare", "-b", "main", repo);
    await Bun.write(join(source, "README.md"), "# integration\n");
    await Bun.write(join(source, "retired.txt"), "obsolete\n");
    await git("add", "README.md", "retired.txt");
    await git("commit", "-qm", "init");
    await git("push", repo, "main");
  } catch (error) {
    restore();
    await rm(root, { recursive: true, force: true });
    throw error;
  }
  const tracked: Array<{ pid: number; kill(sig?: number | NodeJS.Signals): void }> = [];
  return {
    adapter,
    root,
    repo,
    mk(prefer = "worktree", baseRef = "main") {
      const driver = createWorkspaceDriver({ root: join(root, "wt"), prefer });
      return driver.create({ executionId: brand(Bun.randomUUIDv7()), repoPath: repo, baseRef });
    },
    async incoming(text) {
      await Bun.write(join(source, "README.md"), text);
      await git("commit", "-qam", "incoming");
      await git("push", repo, "HEAD:refs/heads/incoming");
      return (await git("rev-parse", "HEAD")).trim();
    },
    track: (p) => void tracked.push(p),
    async cleanup() {
      restore();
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

async function reapAndVerify(dir: string, known: Set<number>) {
  const left = await liveProcs(dir, known);
  for (const o of left) {
    try {
      process.kill(o.pid, "SIGKILL");
    } catch {
      /* gone */
    }
  }
  let survivors = await liveProcs(dir, known);
  // SIGKILL delivery is asynchronous; do not start a replacement while a tool can still write.
  const deadline = Date.now() + 5000;
  while (survivors.length && Date.now() < deadline) {
    await Bun.sleep(20);
    survivors = await liveProcs(dir, known);
  }
  if (survivors.length) throw new Error(`agent processes survived: ${JSON.stringify(survivors)}`);
}

type RunOptions = {
  killWhen?: (event: AgentEvent) => boolean | Promise<boolean>;
  firstRequestIncludes?: string[];
  fault?: "reject" | "overload" | "malformed" | "abort" | "crash";
};

type RunCase = Omit<Probe, "fork"> & { ws: Workspace; publishing?: boolean } & (
    | { prompt: string }
    | { resume: Extract<ChildSpec["input"], { sessionId: string }> & Pick<Probe, "fork"> }
  );

export async function runChild(sandbox: Sandbox, args: RunCase, opts: RunOptions = {}) {
  const { adapter } = sandbox;
  const { fault } = opts;
  const requests: string[][] = [];
  let missing: string[] = [];
  let killedTree = new Set<number>();
  async function crash() {
    killedTree = await descendantsOf(proc.pid);
    proc.kill("SIGKILL");
  }
  const server =
    fault &&
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.method !== "POST") return new Response(null, { status: 404 });
        const body: { stream?: boolean; messages?: object[]; tools?: { name?: string; function?: { name: string } }[] } = JSON.parse(
          await request.text(),
        );
        // Claude can stream a tool-free title request before the agent turn. Never inject faults into it.
        if (!body.stream || !body.tools?.length) return new Response(null, { status: 400 });
        if (!requests.length && opts.firstRequestIncludes) {
          const context = JSON.stringify(body.messages ?? []);
          missing = opts.firstRequestIncludes.filter((part) => !context.includes(part));
        }
        requests.push(body.tools.map((t) => t.name ?? t.function?.name ?? ""));
        if (fault === "crash") {
          // Session announcement can precede the CLI flushing its prompt. Hold the first response until resumable.
          while (proc.exitCode === null && proc.signalCode === null) {
            const start = events.find((e) => e.type === "status" && e.status === "session_started");
            if (start?.type === "status" && start.status === "session_started" && (await adapter.isSessionStored(start.sessionId, args.ws)))
              break;
            await Bun.sleep(20);
          }
          await crash();
          return new Response(null, { status: 503 });
        }
        if (fault === "abort") {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(": streaming\n\n"));
              setImmediate(() => proc.kill("SIGTERM"));
            },
          });
          return new Response(stream, {
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        if (fault === "malformed") return new Response("{", { headers: { "Content-Type": "application/json" } });
        const overload = fault === "overload";
        return Response.json(
          { type: "error", error: { type: overload ? "overloaded_error" : "invalid_request_error", message: "contract rejection" } },
          { status: overload ? 503 : 400, headers: { "Retry-After": "1" } },
        );
      },
    });
  const probe: Probe = {};
  if (args.onToolCall) probe.onToolCall = args.onToolCall;
  if (args.interrupt) probe.interrupt = args.interrupt;
  let input: ChildSpec["input"];
  if ("resume" in args) {
    const { fork, ...resume } = args.resume;
    if (fork) probe.fork = fork;
    input = resume;
  } else input = { prompt: args.prompt };
  const spec = {
    workspace: args.ws,
    role: args.publishing ? "publishing" : "job",
    env: { NIRVANA_EXECUTION_ID: args.ws.executionId },
    input,
  } satisfies Pick<ChildSpec, "workspace" | "role" | "env" | "input">;
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "child.ts")], {
    cwd: args.ws.path,
    env: safeEnv({
      ...spec.env,
      ...(await adapter.credentials(sandbox.root, server ? server.url.origin : undefined)),
    }),
    stdout: "pipe",
    stderr: "pipe",
    stdin: new Blob([JSON.stringify({ entry: adapter.entry, spec, probe })]),
  });
  sandbox.track(proc);
  const events: AgentEvent[] = [];
  const label = `${adapter.name} ${spec.role} ${"resume" in args ? "resume" : "start"}`;
  let progress = "startup";
  const { promise: stalled, reject } = Promise.withResolvers<never>();
  const idle = setTimeout(() => reject(new Error(`${label}: no progress for 60s after ${progress}`)), 60_000);
  const diagnostics = async () => {
    const { value } = await proc.stderr.pipeThrough(new TextDecoderStream()).getReader().read();
    if (value) throw new Error(`${label}: ${value.trim()}`);
  };
  const collect = async () => {
    let rest = "";
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const event: AgentEvent = JSON.parse(line);
        events.push(event);
        if (event.type === "status" && event.status === "retrying" && fault !== "overload" && fault !== "malformed") {
          throw new Error(`${label}: provider retry ${event.attempt}: ${event.message}`);
        }
        if (event.type !== "status" || event.status === "session_started" || event.status === "tool_output") {
          progress = event.type === "status" ? event.status : event.type === "tool_call" ? event.name : event.type;
          idle.refresh();
        }
        if (!killedTree.size && (await opts.killWhen?.(event))) await crash();
      }
    }
  };
  let code: number;
  try {
    [code] = await Promise.race([Promise.all([proc.exited, collect(), diagnostics()]), stalled]);
  } finally {
    if (server) server.stop(true);
    clearTimeout(idle);
  }
  if (code !== 0 && proc.signalCode !== "SIGKILL") throw new Error(`agent child exited ${proc.signalCode ?? code}`);
  const last = events.at(-1);
  if (missing.length) throw new Error(`${label}: first model request omitted ${missing.join(", ")}`);
  if (fault && !requests.length) throw new Error(`${label}: no tool-bearing stream at fault endpoint: ${JSON.stringify(last)}`);
  if (fault === "reject" || fault === "overload" || fault === "malformed") {
    if (last?.type !== "result" || last.outcome !== "failed" || !last.summary.trim()) {
      throw new Error(`${label}: expected failure on ${fault}: ${JSON.stringify(last)}`);
    }
  } else if (last?.type === "result" && last.outcome === "failed") throw new Error(`${adapter.name}: ${last.summary}`);
  if (opts.killWhen || fault === "crash" || args.interrupt === "restoring") {
    if (proc.signalCode !== "SIGKILL" || last?.type === "result" || last?.type === "question") {
      throw new Error(`${label}: did not interrupt the run at the requested boundary: ${JSON.stringify(last)}`);
    }
    await reapAndVerify(args.ws.path, killedTree);
  } else {
    if (code !== 0 || (last?.type !== "result" && last?.type !== "question")) throw new Error("agent ended without a terminal event");
    if (events.some((e) => e !== last && (e.type === "result" || e.type === "question"))) throw new Error("event after end of run");
  }
  return { events, requests };
}
