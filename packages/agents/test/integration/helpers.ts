/**
 * Shared helpers for the opt-in real-model integration tests (not a test file: bun only collects *.test.ts).
 * Opt in with NIRVANA_INTEGRATION=1; see packages/agents/README.md.
 */
import { watch } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { descendantsOf, findMarked, isRunning, signalProcess, waitForExit } from "@nirvana/juggler";
import { createWorkspaceDriver, runChecked, safeEnv, type Workspace } from "@nirvana/workspace";
import type { AcceptanceAdapter, ChildSpec } from "./adapter.ts";
import type { Probe } from "./child.ts";
import { brand } from "../helpers.ts";
import type { AgentEvent, AgentSessionId } from "../../src/index.ts";

export const INTEGRATION = process.env.NIRVANA_INTEGRATION === "1";
/** Whole case, including multiple sessions. Each child also has a progress deadline. */
export const TEST_TIMEOUT_MS = 6 * 60_000;

export interface Sandbox {
  adapter: AcceptanceAdapter;
  root: string;
  repo: string;
  mk(prefer?: Workspace["driver"], baseRef?: string): Promise<Workspace>;
  incoming(text: string): Promise<string>;
  /** Kill leftover processes (of its executions, or registered children) and delete the temp dir. */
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
  const executions: Workspace["executionId"][] = [];
  return {
    adapter,
    root,
    repo,
    mk(prefer = "worktree", baseRef = "main") {
      const driver = createWorkspaceDriver({ root: join(root, "wt"), prefer });
      const executionId: Workspace["executionId"] = brand(Bun.randomUUIDv7());
      executions.push(executionId);
      return driver.create({ executionId, repoPath: repo, baseRef });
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
      try {
        const known = await Promise.all(tracked.map(async ({ pid }) => [pid, ...(await descendantsOf(pid))]));
        await endProcesses(executions, new Set(known.flat()));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

/** Kills the processes of these executions, and the known ones, until none is left: a tool could still write. */
async function endProcesses(executions: readonly string[], known: ReadonlySet<number>) {
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    const marked = await Promise.all(executions.map((id) => findMarked("NIRVANA_EXECUTION_ID", id)));
    const left = new Set([...marked.flat(), ...[...known].filter(isRunning)]);
    if (left.size === 0) return;
    if (deadline.aborted) throw new Error(`agent processes survived: ${[...left].join(", ")}`);
    for (const pid of left) signalProcess(pid, "SIGKILL");
    await Promise.all([...left].map((pid) => waitForExit(pid, deadline)));
  }
}

type RunOptions = {
  onEvent?: (event: AgentEvent) => void;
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
    killedTree = new Set([proc.pid, ...(await descendantsOf(proc.pid))]);
    proc.kill("SIGKILL");
  }
  const server =
    (fault || args.interrupt === "before-start") &&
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
          const start = await Promise.race([session.promise, proc.exited.then(() => null)]);
          if (start === null) return new Response(null, { status: 503 });
          let changed = Promise.withResolvers<null>();
          const watcher = watch(join(sandbox.root, "home"), { recursive: true }, () => changed.resolve(null));
          watcher.on("error", (error) => changed.reject(error));
          try {
            while (proc.exitCode === null && proc.signalCode === null) {
              if (await adapter.isSessionStored(start, args.ws)) {
                await crash();
                break;
              }
              await Promise.race([changed.promise, proc.exited]);
              changed = Promise.withResolvers<null>();
            }
          } finally {
            watcher.close();
          }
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
  const session = Promise.withResolvers<AgentSessionId>();
  const label = `${adapter.name} ${spec.role} ${"resume" in args ? "resume" : "start"}`;
  let progress = "startup";
  const { promise: stalled, reject } = Promise.withResolvers<never>();
  const idle = setTimeout(() => reject(new Error(`${label}: no progress for 60s after ${progress}`)), 60_000);
  async function diagnostics() {
    const lines = createInterface({ input: Readable.fromWeb(proc.stderr), crlfDelay: Infinity });
    for await (const line of lines) {
      if (!adapter.isModelNotice?.(line)) throw new Error(`${label}: ${line}`);
      process.stderr.write(`${line}\n`);
    }
  }
  const collect = async () => {
    let rest = "";
    for await (const chunk of proc.stdout.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const event: AgentEvent = JSON.parse(line);
        events.push(event);
        if (event.type === "status" && event.status === "session_started") session.resolve(event.sessionId);
        opts.onEvent?.(event);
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
  if (args.interrupt === "before-start" && requests.length) throw new Error(`${label}: requested a model after abort`);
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
    await endProcesses([args.ws.executionId], killedTree);
  } else {
    if (code !== 0 || (last?.type !== "result" && last?.type !== "question")) throw new Error("agent ended without a terminal event");
    if (events.some((e) => e !== last && (e.type === "result" || e.type === "question"))) throw new Error("event after end of run");
  }
  return { events, requests };
}
