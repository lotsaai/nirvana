import { homedir, hostname } from "node:os";
import { join } from "node:path";
import envPaths from "env-paths";
import type { WorkerTags, ExecutionId } from "@nirvana/nirvanad/model";

export const AGENTS = ["claude", "pi"] as const;
export type AgentName = (typeof AGENTS)[number];

export type RetrySettings = {
  /** Retries after the first attempt: 2, so a call has three attempts (docs/design/v0.md, 5.4). */
  retries: number;
  /** Seconds before the first retry. Each further delay is twice the one before. */
  retryDelay: number;
};

/** The daemon's configuration, from the environment only. The token is never logged or written anywhere. */
export type WorkspacedConfig = {
  /** Names the state directory `<dataDir>/worker-<name>`. */
  name: string;
  token: string;
  /** `http://` or `https://` address of the control plane. */
  url: string;
  /** worker.db and the job executions' directories: the OS data directory (`$XDG_DATA_HOME/nirvana` on Linux). */
  dataDir: string;
  /** Bare mirrors of the repositories: `~/nirvana/checkouts/<name>`. */
  checkoutsDir: string;
  /** One workspace per job execution, and the jj hubs: `~/nirvana/worktrees`. */
  worktreesDir: string;
  /** Total number of slots. */
  capacity: number;
  tags: WorkerTags;
  retry: RetrySettings;
  /** The largest request that the control plane accepts, in bytes. A larger checkpoint is sent without its diff. */
  requestBodyLimit: number;
  /** Names of the environment variables that the agents' harnesses need to sign in. */
  credentialEnv: string[];
  version: string;
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const TYPES = ["host", "sandbox", "cloudsandbox"] as const;
const ROLES = ["heavy", "neutral", "light"] as const;
const OS: { [platform: string]: string } = { linux: "linux", darwin: "macos" };
const ARCH: { [arch: string]: string } = { x64: "x86_64", arm64: "arm64" };

type Environment = { [name: string]: string | undefined };

const csv = (s: string | undefined): string[] =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");

function oneOf<T extends string>(env: Environment, name: string, values: readonly T[], fallback: T): T {
  const raw = env[name] || fallback;
  const value = values.find((v) => v === raw);
  if (value === undefined) throw new Error(`${name} must be one of ${values.join(", ")}`);
  return value;
}

function whole(env: Environment, name: string, fallback: number, min: number): number {
  const value = Number(env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < min) throw new Error(`${name} must be a whole number of at least ${min}`);
  return value;
}

/**
 * NIRVANA_WORKER_TOKEN (required), NIRVANA_URL (http://127.0.0.1:7878), NIRVANA_WORKER_NAME (the host name),
 * NIRVANA_WORKER_CAPACITY (1), NIRVANA_WORKER_AGENTS (claude,pi), NIRVANA_WORKER_TYPE (host), NIRVANA_WORKER_GPU,
 * NIRVANA_WORKER_ROLE (neutral), NIRVANA_RETRY_DELAY (1, in seconds), NIRVANA_REQUEST_BODY_LIMIT (100000000, in bytes),
 * NIRVANA_CREDENTIAL_ENV.
 * An error names the variable and never its value.
 */
export function loadConfig(env: Environment = process.env): WorkspacedConfig {
  const name = env.NIRVANA_WORKER_NAME || hostname();
  if (!NAME.test(name)) throw new Error("NIRVANA_WORKER_NAME must be 1 to 64 characters of A-Z a-z 0-9 . _ -");
  const token = env.NIRVANA_WORKER_TOKEN;
  if (!token) throw new Error("NIRVANA_WORKER_TOKEN is required");
  const url = env.NIRVANA_URL || "http://127.0.0.1:7878";
  if (!/^https?:\/\//u.test(url)) throw new Error("NIRVANA_URL must be an http:// or https:// address");
  const agents = csv(env.NIRVANA_WORKER_AGENTS ?? AGENTS.join(","));
  if (agents.length === 0 || agents.some((a) => !AGENTS.some((known) => known === a))) {
    throw new Error(`NIRVANA_WORKER_AGENTS must be a comma list of ${AGENTS.join(", ")}`);
  }
  const credentialEnv = csv(env.NIRVANA_CREDENTIAL_ENV);
  if (credentialEnv.some((n) => !ENV_NAME.test(n))) throw new Error("NIRVANA_CREDENTIAL_ENV must be a comma list of variable names");
  const home = join(homedir(), "nirvana");
  return {
    name,
    token,
    url,
    dataDir: envPaths("nirvana", { suffix: "" }).data,
    checkoutsDir: join(home, "checkouts", name),
    worktreesDir: join(home, "worktrees"),
    capacity: whole(env, "NIRVANA_WORKER_CAPACITY", 1, 1),
    tags: {
      os: OS[process.platform] ?? process.platform,
      arch: ARCH[process.arch] ?? process.arch,
      agents: [...new Set(agents)],
      type: oneOf(env, "NIRVANA_WORKER_TYPE", TYPES, "host"),
      role: oneOf(env, "NIRVANA_WORKER_ROLE", ROLES, "neutral"),
      ...(env.NIRVANA_WORKER_GPU ? { gpu: env.NIRVANA_WORKER_GPU } : {}),
    },
    retry: { retries: 2, retryDelay: whole(env, "NIRVANA_RETRY_DELAY", 1, 1) },
    requestBodyLimit: whole(env, "NIRVANA_REQUEST_BODY_LIMIT", 100_000_000, 1),
    credentialEnv,
    version: "0.0.0",
  };
}

export const workerDir = (c: Pick<WorkspacedConfig, "dataDir" | "name">) => join(c.dataDir, `worker-${c.name}`);
export const workerDbPath = (c: Pick<WorkspacedConfig, "dataDir" | "name">) => join(workerDir(c), "worker.db");
export const executionDir = (c: Pick<WorkspacedConfig, "dataDir" | "name">, id: ExecutionId) => join(workerDir(c), "executions", id);
