#!/usr/bin/env bun
import { resolve } from "node:path";
import { fileJournal, gitRepository, httpTransfer, localEnvironment } from "@nirvana/local-execution";
import { consoleLog as log, httpUrl, positiveInteger, required, systemTime as time } from "@nirvana/runtime";
import { openWebSocket, postJson } from "@nirvana/runtime/client";
import { idempotencyKey, parseDef } from "@nirvana/wire";
import { createControlLink, createRpcForge, createWorker, MAX_DELAY, WORKER_DEFAULTS as defaults } from "@nirvana/worker";
import manifest from "../package.json" with { type: "json" };

// The environment of docs/design/wire-v0.md, 9.2.
const { env } = process;
const milliseconds = (name: string, fallback: number) => positiveInteger(env, name, fallback, MAX_DELAY);
const driver = env.NIRVANA_WORKSPACE_DRIVER || "jj";
if (driver !== "jj" && driver !== "worktree") throw new Error(`NIRVANA_WORKSPACE_DRIVER is not jj or worktree: ${driver}`);
const dataDir = resolve(required(env, "NIRVANA_DATA_DIR"));
// The contract has both as optional, for a worker with harnesses and a forge of its own. This one has neither yet.
const agentBin = resolve(required(env, "NIRVANA_AGENT_BIN"));
const forgeUrl = httpUrl(env, "NIRVANA_FORGE_RPC_URL");
const timeout = milliseconds("NIRVANA_HTTP_TIMEOUT_MS", defaults.timeout);
const tags = parseDef("WorkerTags", required(env, "NIRVANA_TAGS"));
const settings = {
  token: required(env, "NIRVANA_WORKER_TOKEN"),
  version: env.NIRVANA_VERSION || manifest.version,
  tags,
  agents: tags.agents,
  capacity: positiveInteger(env, "NIRVANA_CAPACITY", defaults.capacity),
  retry: { timeout, delay: milliseconds("NIRVANA_RETRY_DELAY_MS", defaults.retryDelay) },
  claimInterval: milliseconds("NIRVANA_CLAIM_INTERVAL_MS", defaults.claimInterval),
};
const connection = {
  controlUrl: httpUrl(env, "NIRVANA_CONTROL_URL"),
  timeout,
  pingInterval: milliseconds("NIRVANA_PING_INTERVAL_MS", defaults.pingInterval),
  pongTimeout: milliseconds("NIRVANA_PONG_TIMEOUT_MS", defaults.pongTimeout),
};
// Agents and other commands inherit the environment, and have no use for the token.
delete env.NIRVANA_WORKER_TOKEN;

const worker = createWorker(settings, {
  link: createControlLink(connection, { open: openWebSocket, time }),
  time,
  log,
  keys: { next: () => idempotencyKey(crypto.randomUUID()) },
  journal: fileJournal(dataDir),
  environment: localEnvironment({ dataDir, driver, agentBin }),
  repository: gitRepository(dataDir),
  forge: createRpcForge(postJson(forgeUrl, timeout)),
  transfer: httpTransfer({ dataDir, timeout }),
});
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.once(signal, () => void worker.stop().then(() => process.exit(0)));
}
worker.start();
