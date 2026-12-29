import { resolve } from "node:path";
import { parseDef } from "@nirvana/wire";
import type { ExecutionSettings } from "./features/execution";
import type { LeaseSettings } from "./features/leases";
import { httpUrl, positiveInteger, required } from "./lib/env.ts";
import { MAX_DELAY } from "./lib/timing.ts";
import manifest from "../package.json" with { type: "json" };

export interface Config {
  readonly leases: LeaseSettings;
  readonly execution: ExecutionSettings;
}

function driverOf(name: string): ExecutionSettings["driver"] {
  if (name !== "jj" && name !== "worktree") throw new Error(`NIRVANA_WORKSPACE_DRIVER is not jj or worktree: ${name}`);
  return name;
}

/** docs/design/wire-v0.md, 9.2. Throws when a variable is missing or invalid. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  // On Linux, every child of this process would then be killed with it, the guard of an agent too (packages/juggler).
  if (env.BUN_FEATURE_FLAG_NO_ORPHANS) throw new Error("workspaced cannot run with BUN_FEATURE_FLAG_NO_ORPHANS or bun --no-orphans");
  const milliseconds = (name: string, fallback: number) => positiveInteger(env, name, fallback, MAX_DELAY);
  const tags = parseDef("WorkerTags", required(env, "NIRVANA_TAGS"));
  const retry = { timeout: milliseconds("NIRVANA_HTTP_TIMEOUT_MS", 2000), delay: milliseconds("NIRVANA_RETRY_DELAY_MS", 1000) };
  return {
    leases: {
      controlUrl: httpUrl(env, "NIRVANA_CONTROL_URL"),
      token: required(env, "NIRVANA_WORKER_TOKEN"),
      version: env.NIRVANA_VERSION || manifest.version,
      tags,
      capacity: positiveInteger(env, "NIRVANA_CAPACITY", 5),
      retry,
      pingInterval: milliseconds("NIRVANA_PING_INTERVAL_MS", 30_000),
      pongTimeout: milliseconds("NIRVANA_PONG_TIMEOUT_MS", 10_000),
      claimInterval: milliseconds("NIRVANA_CLAIM_INTERVAL_MS", 300_000),
    },
    execution: {
      dataDir: resolve(required(env, "NIRVANA_DATA_DIR")),
      driver: driverOf(env.NIRVANA_WORKSPACE_DRIVER || "jj"),
      agents: tags.agents,
      // The contract has both as optional, for a worker with harnesses and a forge of its own. This one has neither yet.
      agentBin: resolve(required(env, "NIRVANA_AGENT_BIN")),
      forgeUrl: httpUrl(env, "NIRVANA_FORGE_RPC_URL"),
      retry,
    },
  };
}
