import type { Database } from "bun:sqlite";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { openSqlite } from "@nirvana/db";
import * as schema from "./schema.ts";

export type WorkerDb = ReturnType<typeof createWorkerDb>;
/** The transaction handle passed to `db.transaction` callbacks. */
export type WorkerTx = Parameters<Parameters<WorkerDb["transaction"]>[0]>[0];

/** Every mutation is one BEGIN IMMEDIATE transaction (the write lock is taken up front). */
export const IMMEDIATE = { behavior: "immediate" } as const;

export const WORKER_MIGRATIONS_FOLDER = join(import.meta.dir, "../drizzle");

export function createWorkerDb(sqlite: Database) {
  return drizzle({ client: sqlite, schema, casing: "snake_case" });
}

/** Apply the committed migration. The daemon's main is the one migrator of worker.db. */
export function migrateWorkerDb(db: WorkerDb): void {
  migrate(db, { migrationsFolder: WORKER_MIGRATIONS_FOLDER });
}

/** Open (creating if needed) a worker.db with nirvana's pragmas; optionally migrate. */
export function openWorkerDb(path: string, opts: { migrate: boolean; busyTimeoutMs?: number }) {
  const sqlite = openSqlite(path, opts.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: opts.busyTimeoutMs });
  const db = createWorkerDb(sqlite);
  if (opts.migrate) migrateWorkerDb(db);
  return { sqlite, db };
}
