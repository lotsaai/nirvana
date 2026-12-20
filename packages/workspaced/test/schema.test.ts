import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { newId } from "@nirvana/protocol";
import { createWorkerDb, migrateWorkerDb, openWorkerDb, workerDbPath, workerDir, sessionDir, loadConfig, secretsOf } from "../src/index.ts";
const canary = (label: string) => `${label}${crypto.randomUUID()}${crypto.randomUUID()}`.replaceAll("-", "");

const mem = () => {
  const { sqlite, db } = openWorkerDb(":memory:", { migrate: true });
  return { sqlite, db };
};
const names = (sqlite: ReturnType<typeof mem>["sqlite"], type: string) =>
  (
    sqlite.query("select name from sqlite_master where type = ? and name not like 'sqlite_%' order by name").all(type) as { name: string }[]
  ).map((r) => r.name);
const ins = (id = newId(), lease = newId(), state = "claimed") =>
  `insert into sessions (id,task_id,lease_id,runner,task,state,dir,created_at,updated_at) values ('${id}','t','${lease}','claude','{}','${state}','/d',0,0)`;

test("migrating an empty file creates sessions and outbox with their indexes; migrating twice is a no-op", () => {
  const { sqlite, db } = mem();
  expect(names(sqlite, "table")).toEqual(["__drizzle_migrations", "outbox", "sessions"]);
  expect(names(sqlite, "index")).toEqual(["outbox_session", "sessions_lease", "sessions_task"]);
  migrateWorkerDb(db);
  expect((sqlite.query("select count(*) n from __drizzle_migrations").get() as { n: number }).n).toBe(2);
  void createWorkerDb;
});

test("every nirvana table has a single text `id` primary key", () => {
  const { sqlite } = mem();
  // `__drizzle_migrations` is Drizzle's own bookkeeping table (serial id), not a nirvana table: the UUID v7 rule does not apply.
  const tables = names(sqlite, "table").filter((n) => n !== "__drizzle_migrations");
  expect(tables).toEqual(["outbox", "sessions"]);
  for (const t of tables) {
    const pk = (sqlite.query(`pragma table_info(${t})`).all() as { name: string; type: string; pk: number }[]).filter((c) => c.pk > 0);
    expect(pk.map((c) => [c.name, c.type.toLowerCase()])).toEqual([["id", "text"]]);
  }
});

test("sessions: the state CHECK and UNIQUE(lease_id); outbox: unique by event id, and the session foreign key", () => {
  const { sqlite } = mem();
  const lease = newId();
  const sid = newId();
  sqlite.run(ins(sid, lease));
  expect(() => sqlite.run(ins(newId(), lease))).toThrow(/UNIQUE/u);
  expect(() => sqlite.run(ins(newId(), newId(), "bogus"))).toThrow(/CHECK constraint failed/u);
  const row = (id: string) => `insert into outbox (id,session_id,type,ts,payload) values ('${id}','${sid}','x','t','{}')`;
  const id = newId();
  sqlite.run(row(id));
  expect(() => sqlite.run(row(id))).toThrow(/UNIQUE/u);
  sqlite.run(row(newId()));
  expect(() => sqlite.run(`insert into outbox (id,session_id,type,ts,payload) values ('${newId()}','${newId()}','x','t','{}')`)).toThrow(
    /FOREIGN KEY/u,
  );
});

test("no fencing number anywhere: lease ids are compared for equality", () => {
  const { sqlite } = mem();
  const all = (sqlite.query("select sql from sqlite_master where sql is not null").all() as { sql: string }[]).map((r) => r.sql).join("\n");
  expect(all).not.toMatch(/fencing|lease_seq/iu);
});

test("config: required values, validation, paths and the redaction secrets", () => {
  const token = canary("tok");
  const base = { NIRVANA_WORKER_NAME: "w1", NIRVANA_WORKER_TOKEN: token };
  const xdg = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = "/tmp/nv"; // env-paths reads the process environment
  const c = loadConfig({
    ...base,
    NIRVANA_WORKER_SLOTS: "3",
    NIRVANA_WORKER_TAGS: "a, b",
    NIRVANA_WORKER_RUNNERS: "pi",
    NIRVANA_CREDENTIAL_ENV: "API_KEY,OTHER",
  });
  if (xdg === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = xdg;
  expect(c).toMatchObject({
    name: "w1",
    slots: 3,
    tags: ["a", "b"],
    runners: ["pi"],
    credentialEnv: ["API_KEY", "OTHER"],
    cpUrl: "ws://127.0.0.1:7878/ws",
    dataDir: "/tmp/nv/nirvana",
    checkoutsDir: join(homedir(), "nirvana", "checkouts", "w1"),
    worktreesDir: join(homedir(), "nirvana", "worktrees"),
  });
  expect(workerDir(c)).toBe("/tmp/nv/nirvana/worker-w1");
  expect(workerDbPath(c)).toBe("/tmp/nv/nirvana/worker-w1/worker.db");
  expect(sessionDir(c, "abc")).toBe("/tmp/nv/nirvana/worker-w1/sessions/abc");
  const key = canary("key");
  expect(secretsOf(c, { API_KEY: key })).toEqual([token, key]);
  for (const bad of [
    { ...base, NIRVANA_WORKER_NAME: "../x" },
    { ...base, NIRVANA_WORKER_TOKEN: "" },
    { ...base, NIRVANA_WORKER_TOKEN: "x".repeat(257) },
    { ...base, NIRVANA_CP_URL: "http://x" },
    { ...base, NIRVANA_WORKER_SLOTS: "0" },
    { ...base, NIRVANA_WORKER_SLOTS: "1001" },
    { ...base, NIRVANA_WORKER_RUNNERS: "gpt" },
    { ...base, NIRVANA_CREDENTIAL_ENV: "BAD NAME" },
  ])
    expect(() => loadConfig(bad)).toThrow();
  // an error never echoes the token
  try {
    loadConfig({ ...base, NIRVANA_WORKER_SLOTS: "zero", NIRVANA_WORKER_TOKEN: token });
  } catch (e) {
    expect(String(e)).not.toContain(token);
  }
});
