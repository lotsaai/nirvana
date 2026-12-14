import { join, resolve } from "node:path";
import { MAX_TOKEN_CHARS } from "@nirvana/protocol";

export type Runner = "claude" | "pi";

/** The daemon's configuration. Environment only (see `loadConfig`); the token is never logged or written anywhere. */
export type WorkspacedConfig = {
  /** Names the data directory `<dataDir>/worker-<name>`. */
  name: string;
  /** The worker's token (hello). A secret: the redactor removes it from every event. */
  token: string;
  /** `ws://` or `wss://` URL of the control plane's `/ws`. */
  cpUrl: string;
  dataDir: string;
  slots: number;
  tags: string[];
  /** Runners this worker offers; the first one runs tasks whose runner is `any`. */
  runners: Runner[];
  /** Names of environment variables whose values are credentials: they are redacted from every event and result. */
  credentialEnv: string[];
  version: string;
};

/** hello lists every unresolved session and the protocol allows 1000 ids; unresolved sessions never exceed the slots (see the transport). */
export const MAX_SLOTS = 1000;
export const DEFAULT_CP_URL = "ws://127.0.0.1:7878/ws";
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

const csv = (s: string | undefined): string[] =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter((x) => x !== "");

/** Where a worker's data lives: all that the commands that never connect (`workspaced cleanup`) need. */
export type WorkerLocation = Pick<WorkspacedConfig, "name" | "dataDir">;

/** NIRVANA_WORKER_NAME (required) and NIRVANA_DATA_DIR (default ./.data), validated as the daemon does. */
export function loadLocation(env: Record<string, string | undefined> = process.env): WorkerLocation {
  const name = env.NIRVANA_WORKER_NAME ?? "";
  if (!NAME.test(name)) throw new Error("NIRVANA_WORKER_NAME is required: 1-64 characters of A-Z a-z 0-9 . _ -");
  return { name, dataDir: resolve(env.NIRVANA_DATA_DIR || ".data") };
}

/**
 * Parse and validate the configuration from an environment:
 *   NIRVANA_WORKER_NAME (required), NIRVANA_WORKER_TOKEN (required), NIRVANA_CP_URL, NIRVANA_DATA_DIR (default ./.data),
 *   NIRVANA_WORKER_SLOTS (1), NIRVANA_WORKER_TAGS (comma list), NIRVANA_WORKER_RUNNERS (claude,pi),
 *   NIRVANA_CREDENTIAL_ENV (comma list of variable names).
 * Throws a plain Error naming the variable (never its value).
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): WorkspacedConfig {
  const { name, dataDir } = loadLocation(env);
  const token = env.NIRVANA_WORKER_TOKEN ?? "";
  if (!token) throw new Error("NIRVANA_WORKER_TOKEN is required");
  if (token.length > MAX_TOKEN_CHARS) throw new Error(`NIRVANA_WORKER_TOKEN must be at most ${MAX_TOKEN_CHARS} characters`);
  const cpUrl = env.NIRVANA_CP_URL || DEFAULT_CP_URL;
  if (!/^wss?:\/\//u.test(cpUrl)) throw new Error("NIRVANA_CP_URL must be a ws:// or wss:// URL");
  const slotsRaw = env.NIRVANA_WORKER_SLOTS || "1";
  const slots = Number(slotsRaw);
  if (!Number.isInteger(slots) || slots < 1 || slots > MAX_SLOTS)
    throw new Error(`NIRVANA_WORKER_SLOTS must be an integer from 1 to ${MAX_SLOTS}`);
  const runners = csv(env.NIRVANA_WORKER_RUNNERS ?? "claude,pi");
  if (!runners.length || runners.length > 2 || runners.some((r) => r !== "claude" && r !== "pi")) {
    throw new Error("NIRVANA_WORKER_RUNNERS must be a comma list of claude and/or pi");
  }
  const credentialEnv = csv(env.NIRVANA_CREDENTIAL_ENV);
  if (credentialEnv.some((n) => !ENV_NAME.test(n))) throw new Error("NIRVANA_CREDENTIAL_ENV must be a comma list of variable names");
  const tags = csv(env.NIRVANA_WORKER_TAGS);
  if (tags.length > 32 || tags.some((t) => t.length > 64)) throw new Error("NIRVANA_WORKER_TAGS: at most 32 tags of 64 characters");
  return {
    name,
    token,
    cpUrl,
    dataDir,
    slots,
    tags,
    runners: [...new Set(runners)] as Runner[],
    credentialEnv,
    version: "0.0.0",
  };
}

/** `<dataDir>/worker-<name>`: worker.db, mirrors/, ws/, sessions/<session-id>/. */
export const workerDir = (c: Pick<WorkspacedConfig, "dataDir" | "name">) => join(c.dataDir, `worker-${c.name}`);
export const workerDbPath = (c: Pick<WorkspacedConfig, "dataDir" | "name">) => join(workerDir(c), "worker.db");
export const sessionDir = (c: Pick<WorkspacedConfig, "dataDir" | "name">, sessionId: string) => join(workerDir(c), "sessions", sessionId);

/** The secret values to redact: the worker token and the values of the configured credential variables (that are set). */
export function secretsOf(
  c: Pick<WorkspacedConfig, "token" | "credentialEnv">,
  env: Record<string, string | undefined> = process.env,
): string[] {
  const out = [c.token];
  for (const n of c.credentialEnv) {
    const v = env[n];
    if (v) out.push(v);
  }
  return out;
}
