import { Database } from "bun:sqlite";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema.ts";

export type ControlDb = ReturnType<typeof createDb>;

/**
 * Open a SQLite file (or ":memory:") with nirvana's pragmas. Pragmas are per connection, so every
 * connection must come through here.
 */
export function openSqlite(path: string, opts: { busyTimeoutMs?: number } = {}): Database {
  const sqlite = new Database(path, { create: true, strict: true });
  sqlite.run("PRAGMA journal_mode = WAL");
  sqlite.run(`PRAGMA busy_timeout = ${Math.trunc(opts.busyTimeoutMs ?? 5000)}`);
  sqlite.run("PRAGMA synchronous = NORMAL");
  sqlite.run("PRAGMA foreign_keys = ON");
  return sqlite;
}

export function createDb(sqlite: Database) {
  return drizzle({ client: sqlite, schema, casing: "snake_case" });
}

// A native path (not `new URL(..).pathname`, which leaves spaces as %20).
export const MIGRATIONS_FOLDER = join(import.meta.dir, "../drizzle");

/**
 * Apply the committed migrations. Run it from exactly one process per database (the control plane's
 * main, or test setup): the migrator uses a deferred transaction, so concurrent migrators on an empty
 * file fail with SQLITE_BUSY or a half-applied migration.
 */
export function migrateDb(db: ControlDb): void {
  migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

/** Open, create the Drizzle handle, and optionally migrate. */
export function openControlDb(path: string, opts: { migrate: boolean; busyTimeoutMs?: number }) {
  const sqlite = openSqlite(path, opts.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: opts.busyTimeoutMs });
  const db = createDb(sqlite);
  if (opts.migrate) migrateDb(db);
  return { sqlite, db };
}
