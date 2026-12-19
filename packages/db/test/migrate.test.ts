import type { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, migrateDb, openControlDb, openSqlite } from "../src/index.ts";

const names = (db: Database, type: string) =>
  (
    db.query("select name from sqlite_master where type = ? and name not like 'sqlite_%' order by name").all(type) as { name: string }[]
  ).map((r) => r.name);

test("migrating an empty file creates the tables, indexes, partial indexes and CHECKs", () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-db-"));
  const { sqlite } = openControlDb(join(dir, "control.db"), { migrate: true });
  expect(names(sqlite, "table")).toEqual(["__drizzle_migrations", "events", "leases", "sessions", "tasks", "workers"]);
  expect(names(sqlite, "index")).toEqual([
    "events_session",
    "leases_expiry",
    "leases_one_active",
    "leases_task",
    "sessions_lease",
    "sessions_task",
    "tasks_status_created",
  ]);
  const sqlOf = (n: string) => (sqlite.query("select sql from sqlite_master where name = ?").get(n) as { sql: string }).sql;
  expect(sqlOf("leases_one_active")).toMatch(/CREATE UNIQUE INDEX .*\(`task_id`\) WHERE .*released_at.* IS NULL/u);
  expect(sqlOf("leases_expiry")).toMatch(/WHERE .*released_at.* IS NULL/u);
  expect(sqlOf("events_session")).toMatch(/CREATE INDEX .*\(`session_id`\)/u);
  expect(sqlOf("sessions_lease")).toMatch(/CREATE UNIQUE INDEX .*\(`lease_id`\)/u);
  for (const [table, ck] of [
    ["tasks", "tasks_status_ck"],
    ["sessions", "sessions_status_ck"],
    ["leases", "leases_release_ck"],
    ["leases", "leases_reason_ck"],
  ] as const) {
    expect(sqlOf(table)).toContain(`CONSTRAINT "${ck}" CHECK`);
  }
});

test("no integer fencing: no fencing_token or lease_seq column anywhere", () => {
  const sqlite = openSqlite(":memory:");
  migrateDb(createDb(sqlite));
  const all = (sqlite.query("select sql from sqlite_master where sql is not null").all() as { sql: string }[]).map((r) => r.sql).join("\n");
  expect(all).not.toMatch(/fencing_token|lease_seq|fencing/iu);
  const cols = names(sqlite, "table").flatMap((t) =>
    (sqlite.query(`pragma table_info(${t})`).all() as { name: string }[]).map((c) => c.name),
  );
  expect(cols).not.toContain("fencing_token");
  expect(cols).not.toContain("lease_seq");
});

test("migrating twice is a no-op", () => {
  const sqlite = openSqlite(":memory:");
  const db = createDb(sqlite);
  migrateDb(db);
  migrateDb(db);
  expect((sqlite.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n).toBe(2);
});

test("CHECK constraints and foreign keys reject bad rows", () => {
  const sqlite = openSqlite(":memory:");
  migrateDb(createDb(sqlite));
  const bad = (sql: string) => expect(() => sqlite.run(sql)).toThrow(/CHECK constraint failed/u);
  bad("insert into tasks (id,title,prompt,repo,base_ref,status,created_at,updated_at) values ('a','t','p','r','m','bogus',0,0)");
  sqlite.run("insert into tasks (id,title,prompt,repo,base_ref,created_at,updated_at) values ('a','t','p','r','m',0,0)");
  sqlite.run("insert into workers (id,host,capacity) values ('w','h','{\"slots\":1}')");
  bad("insert into leases (id,task_id,worker_id,expires_at,release_reason,released_at,created_at) values ('l','a','w',1,'bogus',1,0)");
  expect(() => sqlite.run("insert into leases (id,task_id,worker_id,expires_at,created_at) values ('l','nope','w',1,0)")).toThrow(
    /FOREIGN KEY/u,
  );
});

test("events are unique by id; there is no sequence column", () => {
  const sqlite = openSqlite(":memory:");
  migrateDb(createDb(sqlite));
  sqlite.run("insert into tasks (id,title,prompt,repo,base_ref,created_at,updated_at) values ('t','t','p','r','m',0,0)");
  sqlite.run("insert into workers (id,host,capacity) values ('w','h','{}')");
  sqlite.run("insert into leases (id,task_id,worker_id,expires_at,created_at) values ('l','t','w',1,0)");
  sqlite.run(
    "insert into sessions (id,task_id,lease_id,worker_id,runner,last_activity_at,created_at) values ('s','t','l','w','claude',0,0)",
  );
  sqlite.run("insert into events (id,session_id,type,ts,payload) values ('e1','s','x','t','{}')");
  expect(() => sqlite.run("insert into events (id,session_id,type,ts,payload) values ('e1','s','y','t','{}')")).toThrow(/UNIQUE/u);
  expect((sqlite.query("pragma table_info(events)").all() as { name: string }[]).map((c) => c.name)).toEqual([
    "id",
    "session_id",
    "type",
    "ts",
    "payload",
  ]);
  expect(() =>
    sqlite.run(
      "insert into sessions (id,task_id,lease_id,worker_id,runner,last_activity_at,created_at) values ('s2','t','l','w','claude',0,0)",
    ),
  ).toThrow(/UNIQUE/u);
});
