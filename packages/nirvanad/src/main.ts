#!/usr/bin/env bun
import { randomBytes } from "node:crypto";
import {
  createControlPlane,
  createEndpoint,
  createIdentities,
  createMemoryCheckpoints,
  createMemoryState,
  DEFAULT_LEASES,
  maxDuration,
} from "@nirvana/control-plane";
import { consoleLog as log, parseAddress, positiveInteger, required, systemTime as time } from "@nirvana/runtime";
import { listen } from "@nirvana/runtime/server";

// The environment of docs/design/wire-v0.md, 9.1.
const { env } = process;
// Required by the contract. Nothing is written there: all state is in memory, and ends with the process.
required(env, "NIRVANA_DATA_DIR");
const address = parseAddress(env, "NIRVANA_LISTEN_ADDR", "127.0.0.1:8787");
const adminToken = required(env, "NIRVANA_ADMIN_TOKEN");
const seconds = (name: string, fallback: number) => positiveInteger(env, name, fallback, maxDuration(time.now()));
const leases = {
  leaseTtl: seconds("NIRVANA_LEASE_TTL_SECONDS", DEFAULT_LEASES.leaseTtl),
  checkpointUrlTtl: seconds("NIRVANA_CHECKPOINT_URL_TTL_SECONDS", DEFAULT_LEASES.checkpointUrlTtl),
  announcements: {
    limit: positiveInteger(env, "NIRVANA_NOTIFY_LIMIT", DEFAULT_LEASES.announcements.limit),
    interval: seconds("NIRVANA_NOTIFY_INTERVAL_SECONDS", DEFAULT_LEASES.announcements.interval),
  },
};

const checkpoints = createMemoryCheckpoints({ secret: randomBytes(32), time });
const identities = createIdentities({ uuid: () => Bun.randomUUIDv7(), token: () => randomBytes(32).toString("base64url") });
const control = createControlPlane({ adminToken, leases }, { state: createMemoryState(), checkpoints, identities, time, log });
const server = listen(address, createEndpoint({ control, checkpoints, log }));
console.log(`nirvanad listens on ${server.url.origin}`);

for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => void server.stop(true));
