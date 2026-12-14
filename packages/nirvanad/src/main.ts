import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { openControlDb } from "@nirvana/db";
import { MAX_TOKEN_CHARS } from "@nirvana/protocol";
import { createControlServer } from "./server.ts";

// nirvanad, the control plane process: migrate control.db, listen on 127.0.0.1, sweep. Configuration is environment only:
//   NIRVANA_ADMIN_TOKEN   required; the admin token (never logged)
//   NIRVANA_DATA_DIR      default ./.data (control.db lives here)
//   NIRVANA_PORT          default 7878; 0 picks a free port
//   NIRVANA_LEASE_TTL_MS  default 30000
//   NIRVANA_SWEEP_INTERVAL_MS  default 5000

const adminToken = process.env.NIRVANA_ADMIN_TOKEN;
if (!adminToken) {
  console.error("NIRVANA_ADMIN_TOKEN is required");
  process.exit(1);
}
if (adminToken.length > MAX_TOKEN_CHARS) {
  console.error(`NIRVANA_ADMIN_TOKEN must be at most ${MAX_TOKEN_CHARS} characters`);
  process.exit(1);
}
const num = (name: string, dflt: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    console.error(`${name} must be a non-negative integer`);
    process.exit(1);
  }
  return n;
};

const dataDir = resolve(process.env.NIRVANA_DATA_DIR || ".data");
mkdirSync(dataDir, { recursive: true });
// This process is the one migrator of control.db.
const { sqlite, db } = openControlDb(join(dataDir, "control.db"), { migrate: true });
const server = createControlServer({
  db,
  adminToken,
  port: num("NIRVANA_PORT", 7878),
  leaseTtlMs: num("NIRVANA_LEASE_TTL_MS", 30_000) || 30_000,
  sweepIntervalMs: num("NIRVANA_SWEEP_INTERVAL_MS", 5000) || 5000,
});
// One line, parsed by tests and scripts.
console.log(`listening ${server.url}`);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await server.stop();
  sqlite.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
