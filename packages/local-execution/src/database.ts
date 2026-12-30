import { Database, SQLiteError } from "bun:sqlite";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { readMigrationFiles } from "drizzle-orm/migrator";

const BUSY_TIMEOUT = 5000;

function enableWal(client: Database): void {
  const deadline = performance.now() + BUSY_TIMEOUT;
  for (;;) {
    try {
      client.run("PRAGMA journal_mode = WAL");
      return;
    } catch (error) {
      if (!(error instanceof SQLiteError) || error.code !== "SQLITE_BUSY" || performance.now() >= deadline) throw error;
      // SQLite can skip the busy handler when concurrent connections try to upgrade to WAL.
      Bun.sleepSync(10);
    }
  }
}

function migrate(client: Database): void {
  const migrations = readMigrationFiles({ migrationsFolder: join(import.meta.dir, "../drizzle") });
  const version = client.query<{ user_version: number }, []>("PRAGMA user_version");
  if ((version.get()?.user_version ?? 0) >= migrations.length) return;

  client
    .transaction(() => {
      if ((version.get()?.user_version ?? 0) >= migrations.length) return;

      // Keep the Drizzle history so databases created before user_version can be opened without replaying migrations.
      client.run("CREATE TABLE IF NOT EXISTS __drizzle_migrations (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)");
      const latest = client
        .query<{ created_at: number }, []>("SELECT created_at FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1")
        .get();
      for (const migration of migrations) {
        if (latest && migration.folderMillis <= latest.created_at) continue;
        for (const statement of migration.sql) client.run(statement);
        client.run("INSERT INTO __drizzle_migrations (hash, created_at) VALUES (?, ?)", [migration.hash, migration.folderMillis]);
      }
      client.run(`PRAGMA user_version = ${migrations.length}`);
    })
    .immediate();
}

export function openDatabase(dataDir: string): Database {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const path = join(dataDir, "worker.db");
  // Records include short-lived upload and download credentials.
  closeSync(openSync(path, "a", 0o600));
  if (process.platform !== "win32") chmodSync(path, 0o600);
  const client = new Database(path, { strict: true });
  try {
    client.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT}`);
    enableWal(client);
    migrate(client);
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
