import { Database } from "bun:sqlite";
import { join } from "node:path";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import * as schema from "./schema.ts";

export type WorkerDb = BunSQLiteDatabase<typeof schema>;

/** Open worker.db and apply the migrations. The daemon is its only user. */
export function openWorkerDb(path: string): { sqlite: Database; db: WorkerDb } {
  const sqlite = new Database(path, { create: true, strict: true });
  sqlite.run("PRAGMA journal_mode = WAL");
  // The record must survive a crash of the machine: a report that was sent may not be forgotten.
  sqlite.run("PRAGMA synchronous = FULL");
  sqlite.run("PRAGMA foreign_keys = ON");
  const db = drizzle({ client: sqlite, schema, casing: "snake_case" });
  migrate(db, { migrationsFolder: join(import.meta.dir, "../../../drizzle") });
  return { sqlite, db };
}
