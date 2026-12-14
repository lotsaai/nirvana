import { expect, test } from "bun:test";
import { createDb, migrateDb, openSqlite } from "../src/index.ts";

test("every nirvana table has a single text `id` primary key", () => {
  const sqlite = openSqlite(":memory:");
  migrateDb(createDb(sqlite));
  const tables = (
    sqlite.query("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").all() as { name: string }[]
  )
    .map((r) => r.name)
    // `__drizzle_migrations` is Drizzle's own bookkeeping table (serial id, owned by the migrator), not a nirvana
    // table, so the UUID v7 primary-key rule does not apply to it.
    .filter((n) => n !== "__drizzle_migrations")
    .sort();
  expect(tables).toEqual(["events", "leases", "sessions", "tasks", "workers"]);
  for (const t of tables) {
    const pk = (sqlite.query(`pragma table_info(${t})`).all() as { name: string; type: string; pk: number }[]).filter((c) => c.pk > 0);
    expect(pk.map((c) => [c.name, c.type.toLowerCase()])).toEqual([["id", "text"]]);
  }
});
