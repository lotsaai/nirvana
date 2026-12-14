import { expect, test } from "bun:test";
import { createDb, openSqlite } from "@nirvana/db";
import { claim } from "../src/index.ts";
import { addTask, addWorker, at, fileDb } from "./helpers.ts";

// The multi-process race relies on writers taking the write lock up front (BEGIN IMMEDIATE). This pins that
// behavior deterministically, in one process, instead of hoping contention shows up.
test("BEGIN IMMEDIATE on one connection makes another connection's BEGIN IMMEDIATE fail with SQLITE_BUSY", () => {
  const { path } = fileDb();
  const a = openSqlite(path);
  const b = openSqlite(path, { busyTimeoutMs: 0 });
  expect(b.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 0 });
  a.run("BEGIN IMMEDIATE");
  try {
    let code: string | undefined;
    try {
      b.run("BEGIN IMMEDIATE");
    } catch (e) {
      code = (e as { code?: string }).code;
    }
    expect(code).toBe("SQLITE_BUSY");
  } finally {
    a.run("ROLLBACK");
  }
  b.run("BEGIN IMMEDIATE"); // free again
  b.run("ROLLBACK");
});

test("pragmas: WAL, foreign keys on, busy_timeout default 5000", () => {
  const { path } = fileDb();
  const c = openSqlite(path);
  expect(c.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(c.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(c.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  expect(c.query("PRAGMA synchronous").get()).toEqual({ synchronous: 1 });
});

test("the real claim takes the write lock up front, even when it would only read", () => {
  const { path, db } = fileDb();
  const w = addWorker(db);
  const t = addTask(db, { status: "done" }); // claim would answer not_queued after a read-only look
  const holderConn = openSqlite(path);
  holderConn.run("BEGIN IMMEDIATE");
  try {
    const busyDb = createDb(openSqlite(path, { busyTimeoutMs: 0 }));
    expect(() => claim(busyDb, { taskId: t, workerId: w, ttlMs: 1, now: at(0) })).toThrow(/database is locked/u);
  } finally {
    holderConn.run("ROLLBACK");
  }
  expect(claim(db, { taskId: t, workerId: w, ttlMs: 1, now: at(0) })).toMatchObject({ ok: false, reason: "not_queued" });
});
