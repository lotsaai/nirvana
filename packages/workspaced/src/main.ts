#!/usr/bin/env bun
import { resolve } from "node:path";
import { fileJournal, gitRepository, httpTransfer, localEnvironment, openDatabase, productionForge } from "@nirvana/local-execution";
import { consoleLog as log, httpUrl, positiveInteger, required, systemTime as time } from "@nirvana/runtime";
import { openWebSocket, postJson } from "@nirvana/runtime/client";
import { idempotencyKey, parseDef } from "@nirvana/wire";
import { createControlLink, createRpcForge, createWorker, MAX_DELAY, WORKER_DEFAULTS as defaults } from "@nirvana/worker";
import { jjUnsupportedReason, probeTools } from "@nirvana/workspace";
import manifest from "../package.json" with { type: "json" };

// The environment of docs/design/wire-v0.md, 9.2.
const { env } = process;
const milliseconds = (name: string, fallback: number) => positiveInteger(env, name, fallback, MAX_DELAY);
const requestedDriver = env.NIRVANA_WORKSPACE_DRIVER || undefined;
if (requestedDriver !== undefined && requestedDriver !== "jj" && requestedDriver !== "worktree")
  throw new Error("NIRVANA_WORKSPACE_DRIVER is not jj or worktree");
const dataDir = resolve(required(env, "NIRVANA_DATA_DIR"));
const agentBin = env.NIRVANA_AGENT_BIN ? resolve(env.NIRVANA_AGENT_BIN) : undefined;
const timeout = milliseconds("NIRVANA_HTTP_TIMEOUT_MS", defaults.timeout);
const tags = parseDef("WorkerTags", required(env, "NIRVANA_TAGS"));
if (agentBin === undefined) {
  const unsupportedAgent = tags.agents.find((agent) => agent !== "claude" && agent !== "pi");
  if (unsupportedAgent !== undefined) throw new Error(`NIRVANA_TAGS advertises an unsupported native agent: ${unsupportedAgent}`);
}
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
const forge = env.NIRVANA_FORGE_RPC_URL
  ? createRpcForge(postJson(httpUrl(env, "NIRVANA_FORGE_RPC_URL"), timeout))
  : productionForge(timeout);
// Agents and other commands inherit the environment, and have no use for the token.
delete env.NIRVANA_WORKER_TOKEN;
delete env.NIRVANA_GITHUB_TOKEN;
delete env.NIRVANA_GITEA_TOKEN;

const tools = requestedDriver === "jj" ? await probeTools() : undefined;
const unsupported = tools && jjUnsupportedReason(tools);
if (unsupported) throw new Error(`jj driver requested but unavailable: ${unsupported}`);

const database = openDatabase(dataDir);
try {
  const worker = createWorker(settings, {
    link: createControlLink(connection, { open: openWebSocket, time }),
    time,
    log,
    keys: { next: () => idempotencyKey(crypto.randomUUID()) },
    journal: fileJournal(database, dataDir),
    environment: localEnvironment(database, {
      dataDir,
      driver: requestedDriver ?? "auto",
      ...(tools && { tools }),
      ...(agentBin && { agentBin }),
    }),
    repository: gitRepository(dataDir),
    forge,
    transfer: httpTransfer({ dataDir, timeout }),
  });
  const shutdown = Promise.withResolvers<null>();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => shutdown.resolve(null));
  worker.start();
  await shutdown.promise;
  await worker.stop();
} finally {
  database.close();
}
process.exit(0);
