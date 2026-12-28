import { parseAddress, positiveInteger, required } from "./lib/env.ts";
import type { LeaseSettings } from "./features/leases";

/** Maximum seconds that still produce a valid 4-digit-year RFC 3339 timestamp. */
const maxDurationSeconds = (): number => Math.floor((Date.UTC(9999, 0, 1) - Date.now()) / 1000);

export interface Config {
  readonly hostname: string;
  readonly port: number;
  readonly adminToken: string;
  readonly leases: LeaseSettings;
}

/** docs/design/wire-v0.md, 9.1. Throws when a variable is missing or invalid. */
export function readConfig(env: NodeJS.ProcessEnv): Config {
  // Required by the contract. Nothing is written there: all state is in memory, and ends with the process.
  required(env, "NIRVANA_DATA_DIR");
  const maxSeconds = maxDurationSeconds();
  return {
    ...parseAddress(env, "NIRVANA_LISTEN_ADDR", "127.0.0.1:8787"),
    adminToken: required(env, "NIRVANA_ADMIN_TOKEN"),
    leases: {
      leaseTtl: positiveInteger(env, "NIRVANA_LEASE_TTL_SECONDS", 30, maxSeconds),
      checkpointUrlTtl: positiveInteger(env, "NIRVANA_CHECKPOINT_URL_TTL_SECONDS", 900, maxSeconds),
      announcements: {
        limit: positiveInteger(env, "NIRVANA_NOTIFY_LIMIT", 1),
        interval: positiveInteger(env, "NIRVANA_NOTIFY_INTERVAL_SECONDS", 5, maxSeconds),
      },
    },
  };
}
