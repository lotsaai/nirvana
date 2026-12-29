import { expect } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { branchName, gitRef } from "@nirvana/wire";
import type {
  AgentEvent,
  AgentRunCommand,
  BranchName,
  Execution,
  ExecutionId,
  Job,
  JobCreateParams,
  JobCreateTarget,
  JobId,
  JobStatus,
  WorkerId,
} from "@nirvana/wire";
import {
  type AgentEnd,
  type AgentRun,
  type AgentStep,
  agentConfig,
  type Checkpoint,
  type DaemonProcess,
  type ExecutionScript,
  FakeForge,
  FaultProxy,
  GitRemote,
  HttpClient,
  type NirvanadOptions,
  recordedRuns,
  recordedSteers,
  SCRIPTED_AGENT,
  SocketClient,
  startNirvanad,
  startWorkspaced,
  unpackCheckpoint,
  VerificationRun,
  type WatchedProcess,
  type WorkspacedOptions,
} from "../src/index.ts";
import { type Defer, TAGS } from "./helpers.ts";
import { ADMIN_TOKEN, nirvanadBin, TestWorker } from "./layer1-helpers.ts";

/** The executable under test: every test starts this one. */
export const workspacedBin = (): string => process.env.WORKSPACED_BIN ?? join(import.meta.dir, "../../packages/workspaced/bin/workspaced");

export const MAIN = branchName("main");
export const MESSAGE = "Add the thing\n\nWhat was done\n---\n# not a comment";

type ProgressEvent = Extract<AgentStep, { readonly kind: "emit" }>["event"];

export const session = (id = "session-1", isSaved = true): AgentStep => ({ kind: "start_session", session_id: id, is_saved: isSaved });
export const emit = (event: ProgressEvent): AgentStep => ({ kind: "emit", event });
export const say = (text: string): AgentStep => emit({ type: "message", text });
export const writes = (path: string, content: string): AgentStep => ({ kind: "write_file", path, content });
export const commits = (message = MESSAGE): AgentStep => ({ kind: "commit", message });
export const done = (summary = "The work is done"): AgentEnd => ({
  kind: "emit",
  event: { type: "result", outcome: "completed", summary },
});
export const fails = (error: string): AgentEnd => ({ kind: "emit", event: { type: "result", outcome: "error", error } });
export const asks: AgentEnd = {
  kind: "emit",
  event: {
    type: "question",
    question_id: "question-1",
    questions: [{ text: "Which one?\nThink.", options: ["a", "b"] }, { text: "And when?" }],
  },
};
export const ASKED = "Which one?\n  Think.\n- a\n- b\n\nAnd when?";
export const hang: AgentEnd = { kind: "hang" };
export const crash: AgentEnd = { kind: "sigkill" };

/** A job agent that changes one file, and whatever publishes it. */
export const WORK: AgentRun = { steps: [session(), writes("work.txt", "work\n")], end: done() };
export const PUBLISH: AgentRun = { steps: [session("publisher-1"), commits()], end: done("Published") };
export const jobRuns = (...runs: readonly AgentRun[]): ExecutionScript => ({ role: "job", execution: "any", runs });
export const publisherRuns = (...runs: readonly AgentRun[]): ExecutionScript => ({ role: "publishing", execution: "any", runs });
export const SCRIPT = [jobRuns(WORK), publisherRuns(PUBLISH)];

const TERMINAL: readonly JobStatus[] = ["completed", "failed", "cancelled", "input_required"];
/** Only a defective worker gets one of these (docs/design/v0.md, 5.4). */
const DEFECTS: readonly number[] = [-32700, -32600, -32601, -32602, -32004, -32005];

/** Fails when the control plane has refused something that a worker should never send, even if the worker went on. */
export function expectNoDefects(proxies: readonly FaultProxy[]): void {
  const defects = proxies.flatMap(({ name, refusals }) => refusals.map((refusal) => ({ proxy: name, ...refusal })));
  expect(defects.filter(({ code }) => DEFECTS.includes(code))).toEqual([]);
}

export async function until<T>(what: string, find: () => Promise<T | null> | T | null, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await find();
    if (found !== null) return found;
    if (Date.now() > deadline) throw new Error(`not within ${timeoutMs} ms: ${what}`);
    await Bun.sleep(10);
  }
}

export interface WorkerOptions extends Partial<Omit<WorkspacedOptions, "controlUrl" | "workerToken" | "agent">> {
  readonly script?: readonly ExecutionScript[];
  readonly agentBin?: string;
  /** Installs the faults that may hit the worker as soon as it is ready. */
  readonly faults?: (proxy: FaultProxy) => void;
}

/** A worker that talks to the control plane without a proxy, so that only its effects can be seen. */
export interface DirectWorker {
  readonly id: WorkerId;
  readonly daemon: DaemonProcess;
  /** Where its scripted agent records what it was told. */
  readonly stateDir: string;
  runsOf(role: "job" | "publishing", execution: ExecutionId): readonly AgentRunCommand[];
  steersOf(execution: ExecutionId): string[];
}

export interface Worker extends DirectWorker {
  readonly proxy: FaultProxy;
}

type JobSettings = Partial<Pick<JobCreateParams, "prompt" | "model" | "thinking_effort" | "weight" | "idle_timeout" | "required_tags">>;

/** With a RUN_ID the evidence is kept, for whoever asked for the run. */
const newRun = (): VerificationRun => new VerificationRun(`${process.env.RUN_ID ?? "test"}-${Bun.randomUUIDv7()}`);

/** Everything that a worker depends on, for one test: a real control plane, a Git remote and a forge. */
export async function startWorld(defer: Defer, options: Omit<NirvanadOptions, "adminToken"> = {}, run = newRun()) {
  process.env.NIRVANAD_BIN = nirvanadBin();
  process.env.WORKSPACED_BIN = workspacedBin();
  const { RUN_ID } = process.env;
  const { evidence } = run;
  const proxies: FaultProxy[] = [];
  if (RUN_ID === undefined) defer(() => rm(evidence.dir, { recursive: true, force: true }));
  defer(() => expectNoDefects(proxies));
  // All of this is registered before anything starts, so that a setup that fails halfway is taken down too.
  const forge = new FakeForge({ headOf: (_repo, branch) => remote.tip(branch), evidence });
  defer(() => forge.stop());
  defer(async () => void (await Promise.all(proxies.map((proxy) => proxy.stop()))));
  // The daemons stop first, while everything that they talk to is still there.
  defer(() => run.cleanup());
  const { url } = await startNirvanad(run, { adminToken: ADMIN_TOKEN, leaseTtlSeconds: 2, notifyIntervalSeconds: 1, ...options });
  const remote = await GitRemote.create(join(run.dir, "origin"));
  const base = await remote.seed({ "a.txt": "base\n", "old.txt": "old\n", ".gitignore": "*.log\n" });
  const admin = new HttpClient({ url, token: ADMIN_TOKEN, evidence, label: "admin" });

  const launch = async (
    { script = SCRIPT, agentBin = SCRIPTED_AGENT, ...rest }: Omit<WorkerOptions, "faults">,
    controlUrl: string,
    host: string,
    registered: (process: DaemonProcess, id: WorkerId) => Promise<void>,
  ): Promise<DirectWorker> => {
    const stateDir = join(run.dir, `agent-of-${host}`);
    const { worker_id: id, token } = await admin.call("worker_add", { host });
    const options: WorkspacedOptions = {
      controlUrl,
      workerToken: token,
      tags: TAGS,
      workspaceDriver: "worktree",
      forgeRpcUrl: forge.url,
      agent: { bin: agentBin, config: agentConfig({ state_dir: stateDir, scripts: script, watch_port: run.watch.port }) },
      retryDelayMs: 20,
      httpTimeoutMs: 1000,
      claimIntervalMs: 200,
      ...rest,
    };
    const daemon = await startWorkspaced(run, options, (process) => registered(process, id));
    return {
      id,
      daemon,
      stateDir,
      runsOf: (role, execution) => recordedRuns(stateDir, role, execution),
      steersOf: (execution) => recordedSteers(stateDir, "job", execution),
    };
  };

  const startWorker = async ({ faults, ...options }: WorkerOptions = {}): Promise<Worker> => {
    const proxy = await FaultProxy.start({ upstream: url, evidence });
    proxies.push(proxy);
    faults?.(proxy);
    /** The control plane has accepted the registration of the process that was started last. */
    const registered = async (process: DaemonProcess): Promise<void> => {
      const before = proxy.callsOf("worker_subscribe").length;
      await until("the registration of the worker", () => {
        if (!process.isRunning) throw new Error("the worker has ended before it registered");
        return proxy
          .callsOf("worker_subscribe")
          .slice(before)
          .some(({ refusal }) => refusal === null)
          ? true
          : null;
      });
    };
    // The control plane knows the worker by the name that its frames have in the evidence.
    return { ...(await launch(options, proxy.url, proxy.name, registered)), proxy };
  };

  const startDirect = (options: Omit<WorkerOptions, "faults"> = {}): Promise<DirectWorker> =>
    launch(options, url, evidence.newName("direct"), async (process, id) => {
      await until("the registration of the worker", async () => {
        if (!process.isRunning) throw new Error("the worker has ended before it registered");
        const { items } = await admin.call("worker_list", { limit: 1000 });
        return items.some((worker) => worker.id === id && worker.active) ? true : null;
      });
    });

  /** A worker that the test itself plays. */
  const joinByHand = async (): Promise<TestWorker> => {
    const { worker_id, token } = await admin.call("worker_add", { host: "by-hand" });
    const socket = await SocketClient.open({ url, token, evidence, label: "by-hand" });
    defer(() => socket.close());
    await socket.call("worker_subscribe", { version: "1", capacity: 5, tags: TAGS });
    return new TestWorker(worker_id, token, socket, TAGS);
  };

  const create = async (target: JobCreateTarget = { base_ref: gitRef("main") }, settings: JobSettings = {}): Promise<JobId> =>
    (await admin.call("job_create", { title: "Title", prompt: "Do it", repo: remote.url, ...settings, ...target })).job_id;
  const get = (job_id: JobId) => admin.call("job_get", { job_id });
  /** The job when it has ended, with the execution that ended it. */
  const settled = (
    job_id: JobId,
    timeoutMs?: number,
  ): Promise<{ readonly job: Job; readonly executions: readonly Execution[]; readonly last: Execution }> =>
    until(
      `end of job ${job_id}`,
      async () => {
        const { job, executions } = await get(job_id);
        const last = executions.at(-1);
        return TERMINAL.includes(job.status) && last ? { job, executions, last } : null;
      },
      timeoutMs,
    );
  const statusIs = (job_id: JobId, status: JobStatus): Promise<true> =>
    until(`${status} of job ${job_id}`, async () => ((await get(job_id)).job.status === status ? true : null));
  /** The execution that a worker got for the job. */
  const executionOf = (job_id: JobId, nth = 1): Promise<Execution> =>
    until(`execution ${nth} of job ${job_id}`, async () => (await get(job_id)).executions[nth - 1] ?? null);

  return { run, url, admin, remote, base, forge, startWorker, startDirect, joinByHand, create, get, settled, statusIs, executionOf };
}

/** The configuration of a worker that records every push which it tries, whatever comes of it. */
export async function recordPushes(dir: string): Promise<{ readonly gitConfig: string; readonly pushes: () => number }> {
  const [hooks, log] = [join(dir, "hooks"), join(dir, "pushes")];
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, "pre-push"), `#!/bin/sh\necho push >> '${log}'\n`, { mode: 0o755 });
  return { gitConfig: `[core]\n\thooksPath = ${hooks}\n`, pushes: () => linesIn(log) };
}

export const linesIn = (file: string): number => (existsSync(file) ? readFileSync(file, "utf8").split("\n").length - 1 : 0);

/** The checkpoint that a worker has stored. */
export const checkpointOf = async ({ proxy }: Worker, execution: ExecutionId): Promise<Checkpoint> =>
  unpackCheckpoint(proxy.uploaded(execution));

/** The transcript as text, by event type. */
export const eventsOf = ({ transcript }: Checkpoint): AgentEvent["type"][] =>
  [...transcript]
    .filter(([path]) => path.endsWith(".jsonl"))
    .flatMap(([, bytes]) =>
      Buffer.from(bytes)
        .toString()
        .trimEnd()
        .split("\n")
        .map((line): AgentEvent => JSON.parse(line))
        .map(({ type }) => type),
    );

/** What agents have left behind, in the order in which they did, that which has ended included. */
export const leftBehind = ({ watch }: VerificationRun): WatchedProcess[] => watch.processes.filter(({ kind }) => kind === "left_behind");

const endOfProcesses = (run: VerificationRun, execution: ExecutionId): Promise<true> =>
  until("the end of its processes", async () =>
    (await run.watch.alive()).some(({ executionId }) => executionId === execution) ? null : true,
  );

/** Nothing of the execution is left on the machine of the worker. */
export async function expectCleaned(run: VerificationRun, worker: Worker, execution: ExecutionId): Promise<void> {
  const path = worker.proxy.callsOf("job_started").find(({ params }) => params.execution_id === execution)?.params.workspace.path;
  await endOfProcesses(run, execution);
  if (path !== undefined) await until("the end of its workspace", () => (existsSync(path) ? null : true));
}

/** Nothing of these executions is left on this machine, whichever worker had them. */
export async function expectGone(run: VerificationRun, executions: readonly Execution[]): Promise<void> {
  for (const { id } of executions) await endOfProcesses(run, id);
  for (const { workspace } of executions) {
    if (workspace) await until("the end of their workspaces", () => (existsSync(workspace.path) ? null : true));
  }
}

export const methodsOf = ({ proxy }: Worker, connection?: number): string[] =>
  proxy.calls.filter((call) => connection === undefined || call.connection === connection).map(({ method }) => method);

/** The branch of a job that names none. Its name has no meaning, so it is what the worker reported. */
export function branchIn({ workspace }: Execution): BranchName {
  if (!workspace) throw new Error("the execution has not started");
  return workspace.branch;
}

export const textOf = (bytes: Uint8Array | null): string | null => (bytes === null ? null : Buffer.from(bytes).toString());
