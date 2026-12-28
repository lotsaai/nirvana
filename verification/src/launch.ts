import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { encodeDef } from "@nirvana/wire";
import type { ExecutionId, WorkerTags } from "@nirvana/wire";
import { checkedRunId, Evidence } from "./evidence.ts";
import { getHealth, isReady } from "./http-client.ts";
import { within } from "./waiting.ts";

const READY_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 5000;
const OUTPUT_GRACE_MS = 500;
const POLL_MS = 20;

export interface ProcessExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | number | null;
}

export interface ExecutionProcess {
  readonly pid: number;
  readonly executionId: string;
}

interface ProcessSpec {
  readonly name: string;
  readonly bin: string;
  readonly env: Readonly<Record<string, string>>;
  readonly evidence: Evidence;
  /** Settles when the process is ready to be used. */
  readonly ready: (process: DaemonProcess) => Promise<void>;
}

/** A daemon under test. It is signalled by its process id only. */
export class DaemonProcess {
  readonly #spec: ProcessSpec;
  #child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  #output: Output;

  private constructor(spec: ProcessSpec) {
    this.#spec = spec;
    ({ child: this.#child, output: this.#output } = spawn(spec));
  }

  /** Leaves no process when the start fails. */
  static async start(spec: ProcessSpec): Promise<DaemonProcess> {
    const daemon = new DaemonProcess(spec);
    await daemon.#untilReady();
    return daemon;
  }

  get pid(): number {
    return this.#child.pid;
  }

  get isRunning(): boolean {
    return this.#child.exitCode === null && this.#child.signalCode === null;
  }

  /** Settles when the present process has ended. */
  async exited(): Promise<ProcessExit> {
    const child = this.#child;
    await child.exited;
    return { code: child.exitCode, signal: child.signalCode };
  }

  /** Crashes the daemon with SIGKILL. */
  async kill(): Promise<void> {
    this.#child.kill("SIGKILL");
    await this.#child.exited;
    await this.#output.end();
  }

  /** SIGTERM, and SIGKILL when that has not ended the process in time. */
  async stop(graceMs = STOP_GRACE_MS): Promise<void> {
    this.#child.kill("SIGTERM");
    try {
      await within(this.#child.exited, graceMs, `exit of ${this.#spec.name}`);
    } catch {
      return this.kill();
    }
    await this.#output.end();
  }

  /** Starts the daemon again, with the same data directory and configuration. Offline it cannot become ready. */
  async restart({ isOffline = false } = {}): Promise<void> {
    if (this.isRunning) throw new Error(`${this.#spec.name} is still running`);
    await this.#output.end();
    ({ child: this.#child, output: this.#output } = spawn(this.#spec));
    if (!isOffline) await this.#untilReady();
  }

  async #untilReady(): Promise<void> {
    try {
      await this.#spec.ready(this);
    } catch (error) {
      await this.kill();
      throw error;
    }
  }
}

interface Output {
  /** After the exit: waits for what the process has still written. */
  end(): Promise<void>;
}

function spawn({ name, bin, env, evidence }: ProcessSpec) {
  const child = Bun.spawn([bin], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  let isOpen = true;
  const write = (file: string) => (text: string) => {
    if (isOpen) evidence.appendText(file, text);
  };
  const copies = Promise.all([copyLines(child.stdout, write(`${name}.stdout.log`)), copyLines(child.stderr, write(`${name}.stderr.log`))]);
  const output: Output = {
    async end() {
      // A process that outlives the daemon can hold the pipes open. What it writes later is dropped.
      await Promise.race([copies, Bun.sleep(OUTPUT_GRACE_MS)]);
      isOpen = false;
    },
  };
  return { child, output };
}

/** By line, because a secret that is cut into two chunks would not be recognised. */
async function copyLines(stream: ReadableStream<Uint8Array>, write: (text: string) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of stream) {
    const text = rest + decoder.decode(chunk, { stream: true });
    const end = text.lastIndexOf("\n") + 1;
    if (end > 0) write(text.slice(0, end));
    rest = text.slice(end);
  }
  if (rest !== "") write(`${rest}\n`);
}

/**
 * One run of an acceptance test. Everything that its daemons write is in `/tmp/nirvana-verify-<run id>/`, which
 * `cleanup` removes.
 */
export class VerificationRun {
  readonly id: string;
  readonly dir: string;
  readonly evidence: Evidence;
  readonly #daemons: DaemonProcess[] = [];
  readonly #executions = new Set<string>();
  #instances = 0;

  constructor(id: string = process.env.RUN_ID ?? Bun.randomUUIDv7()) {
    if (process.platform !== "linux") {
      throw new Error(`orphaned processes are found through /proc, which ${process.platform} does not have`);
    }
    this.id = checkedRunId(id);
    this.dir = `/tmp/nirvana-verify-${id}`;
    // Fails when another run has this id: two runs must not share a directory.
    mkdirSync(this.dir);
    this.evidence = new Evidence(id);
  }

  /** The process scan also finds this execution when nothing in the environment of its process names this run. */
  expectExecution(id: ExecutionId): void {
    this.#executions.add(id);
  }

  /** A name and the directories of one more daemon. */
  newInstance(kind: string): {
    readonly name: string;
    readonly dataDir: string;
    readonly home: string;
    readonly env: Record<string, string>;
  } {
    this.#instances += 1;
    const name = `${kind}-${this.#instances}`;
    const [dataDir, home, tmp] = [join(this.dir, name, "data"), join(this.dir, name, "home"), join(this.dir, name, "tmp")];
    for (const dir of [dataDir, home, tmp]) mkdirSync(dir, { recursive: true });
    // An allowlist: the developer's secrets are in the environment too. Scripts that name bun get the present one.
    const env = {
      PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
      LANG: "C.UTF-8",
      HOME: home,
      TMPDIR: tmp,
      NIRVANA_DATA_DIR: dataDir,
    };
    return { name, dataDir, home, env };
  }

  async start(spec: Omit<ProcessSpec, "evidence">): Promise<DaemonProcess> {
    const daemon = await DaemonProcess.start({ ...spec, evidence: this.evidence });
    this.#daemons.push(daemon);
    return daemon;
  }

  /** The live processes that carry NIRVANA_EXECUTION_ID of an execution of this run. */
  findProcesses(): ExecutionProcess[] {
    return readdirSync("/proc")
      .filter((entry) => /^\d+$/u.test(entry))
      .flatMap((entry) => {
        const env = environmentOf(entry);
        const executionId = env.find((item) => item.startsWith(EXECUTION_ENV))?.slice(EXECUTION_ENV.length);
        const isOurs =
          executionId !== undefined && (this.#executions.has(executionId) || env.some((item) => item.includes(`${this.dir}/`)));
        return isOurs ? [{ pid: Number(entry), executionId }] : [];
      });
  }

  /**
   * Stops the daemons, looks for processes that their executions left behind, and removes the run directory in every case.
   * Rejects when there are such processes. It does not stop them: that was the task of the daemon.
   */
  async cleanup(): Promise<void> {
    try {
      await Promise.all(this.#daemons.filter(({ isRunning }) => isRunning).map((daemon) => daemon.stop()));
      const orphans = this.findProcesses();
      if (orphans.length > 0) {
        const list = orphans.map(({ pid, executionId }) => `pid ${pid} of execution ${executionId}`).join(", ");
        throw new Error(`orphaned processes: ${list}`);
      }
    } finally {
      rmSync(this.dir, { recursive: true, force: true });
    }
  }
}

const EXECUTION_ENV = "NIRVANA_EXECUTION_ID=";

/** Empty for a process that has ended in the meantime, and for one of another user. */
function environmentOf(pid: string): string[] {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(String(error.code))) return [];
    throw error;
  }
}

function executable(variable: "NIRVANAD_BIN" | "WORKSPACED_BIN"): string {
  const bin = process.env[variable];
  if (!bin) throw new Error(`${variable} is not set: it is the executable to test`);
  if (!existsSync(bin)) throw new Error(`${variable} does not exist: ${bin}`);
  return bin;
}

/** Leaves out what is not set, so that the daemon uses its default. */
const setOnly = (env: Readonly<Record<string, string | number | undefined>>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).flatMap(([name, value]) => (value === undefined ? [] : [[name, String(value)]])));

/** docs/design/wire-v0.md, 9.1. */
export interface NirvanadOptions {
  readonly adminToken: string;
  readonly leaseTtlSeconds?: number;
  readonly notifyLimit?: number;
  readonly notifyIntervalSeconds?: number;
  readonly checkpointUrlTtlSeconds?: number;
  readonly readyTimeoutMs?: number;
}

export interface Nirvanad {
  readonly process: DaemonProcess;
  /** The base HTTP URL. It stays the same after a restart. */
  readonly url: string;
}

export async function startNirvanad(run: VerificationRun, options: NirvanadOptions): Promise<Nirvanad> {
  const bin = executable("NIRVANAD_BIN");
  run.evidence.addSecret(options.adminToken);
  const { name, env } = run.newInstance("nirvanad");
  const address = `127.0.0.1:${await freePort()}`;
  const url = `http://${address}`;
  const process = await run.start({
    name,
    bin,
    env: {
      ...env,
      ...setOnly({
        NIRVANA_LISTEN_ADDR: address,
        NIRVANA_ADMIN_TOKEN: options.adminToken,
        NIRVANA_LEASE_TTL_SECONDS: options.leaseTtlSeconds,
        NIRVANA_NOTIFY_LIMIT: options.notifyLimit,
        NIRVANA_NOTIFY_INTERVAL_SECONDS: options.notifyIntervalSeconds,
        NIRVANA_CHECKPOINT_URL_TTL_SECONDS: options.checkpointUrlTtlSeconds,
      }),
    },
    ready: (daemon) => untilHealthy(daemon, name, url, options.readyTimeoutMs ?? READY_TIMEOUT_MS),
  });
  return { process, url };
}

/** docs/design/wire-v0.md, 9.2. */
export interface WorkspacedOptions {
  readonly controlUrl: string;
  readonly workerToken: string;
  readonly tags: WorkerTags;
  readonly version?: string;
  readonly capacity?: number;
  readonly workspaceDriver?: "jj" | "worktree";
  readonly forgeRpcUrl?: string;
  readonly agent?: { readonly bin: string; readonly config: string };
  readonly retryDelayMs?: number;
  readonly httpTimeoutMs?: number;
  readonly pingIntervalMs?: number;
  readonly pongTimeoutMs?: number;
  readonly claimIntervalMs?: number;
  /** Added to the Git configuration of the worker's user. */
  readonly gitConfig?: string;
}

/**
 * Who a worker is. Git and jj use the identity of the worker's user, and the drivers set none (docs/design/v0.md, 5.13):
 * without this, nothing in the isolated home directory could commit.
 */
export function writeIdentity(home: string): void {
  // These lines mean the same to Git and in TOML.
  const identity = '[user]\nname = "Verification Worker"\nemail = "worker@example.test"\n';
  const jj = join(home, ".config/jj");
  mkdirSync(jj, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), identity);
  writeFileSync(join(jj, "config.toml"), identity);
}

/**
 * It is ready for work when the control plane has answered its `worker_subscribe`. Only the caller can observe that, and
 * says with `ready` when it has happened. Without it, the process is only started.
 */
export async function startWorkspaced(
  run: VerificationRun,
  options: WorkspacedOptions,
  ready: (daemon: DaemonProcess) => Promise<void> = async () => {},
): Promise<DaemonProcess> {
  const bin = executable("WORKSPACED_BIN");
  run.evidence.addSecret(options.workerToken);
  const { name, home, env } = run.newInstance("workspaced");
  writeIdentity(home);
  if (options.gitConfig !== undefined) appendFileSync(join(home, ".gitconfig"), options.gitConfig);
  return run.start({
    name,
    bin,
    env: {
      ...env,
      ...setOnly({
        NIRVANA_CONTROL_URL: options.controlUrl,
        NIRVANA_WORKER_TOKEN: options.workerToken,
        NIRVANA_TAGS: encodeDef("WorkerTags", options.tags),
        NIRVANA_VERSION: options.version,
        NIRVANA_CAPACITY: options.capacity,
        NIRVANA_WORKSPACE_DRIVER: options.workspaceDriver,
        NIRVANA_FORGE_RPC_URL: options.forgeRpcUrl,
        NIRVANA_AGENT_BIN: options.agent?.bin,
        NIRVANA_AGENT_CONFIG: options.agent?.config,
        NIRVANA_RETRY_DELAY_MS: options.retryDelayMs,
        NIRVANA_HTTP_TIMEOUT_MS: options.httpTimeoutMs,
        NIRVANA_PING_INTERVAL_MS: options.pingIntervalMs,
        NIRVANA_PONG_TIMEOUT_MS: options.pongTimeoutMs,
        NIRVANA_CLAIM_INTERVAL_MS: options.claimIntervalMs,
      }),
    },
    ready,
  });
}

async function freePort(): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const server = createServer();
  server.on("error", reject);
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    server.close(() => {
      if (address === null || typeof address === "string") reject(new Error("no free port"));
      else resolve(address.port);
    });
  });
  return promise;
}

async function untilHealthy(daemon: DaemonProcess, name: string, url: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = "no answer";
  while (Date.now() < deadline) {
    try {
      const health = await getHealth(url, Math.max(deadline - Date.now(), 1));
      // The answer counts only while the process lives: another one may have taken the port.
      if (isReady(health) && daemon.isRunning) return;
      last = `HTTP ${health.status} ${health.body}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (!daemon.isRunning) {
      const { code, signal } = await daemon.exited();
      throw new Error(`${name} ended before it was ready (${signal ?? `exit ${code}`}). See ${name}.stderr.log in the evidence`);
    }
    await Bun.sleep(POLL_MS);
  }
  throw new Error(`${name} was not ready within ${timeoutMs} ms. The last answer of GET /healthz: ${last}`);
}
