import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, migrateDb, openControlDb, openSqlite, tasks, workers } from "@nirvana/db";
import { newId, type Json } from "@nirvana/protocol";

/** A migrated in-memory control.db. */
export function memDb() {
  const sqlite = openSqlite(":memory:");
  const db = createDb(sqlite);
  migrateDb(db);
  return { sqlite, db };
}

/** A migrated control.db file in a fresh temp dir. */
export function fileDb() {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-cp-"));
  const path = join(dir, "control.db");
  return { dir, path, ...openControlDb(path, { migrate: true }) };
}

export function addWorker(db: ReturnType<typeof memDb>["db"], o: Partial<typeof workers.$inferInsert> = {}): string {
  const id = o.id ?? newId();
  db.insert(workers)
    .values({ host: "h", capacity: { slots: 2 }, runners: ["claude"], tags: ["linux"], status: "online", ...o, id })
    .run();
  return id;
}

export function addTask(db: ReturnType<typeof memDb>["db"], o: Partial<typeof tasks.$inferInsert> = {}): string {
  const id = o.id ?? newId();
  db.insert(tasks)
    .values({ title: "t", prompt: "p", repo: "r", baseRef: "main", requiredTags: ["linux"], createdAt: 0, updatedAt: 0, ...o, id })
    .run();
  return id;
}

/** A fixed clock for ops: `now: at(500)`. */
export const at = (ms: number) => () => ms;

/** Narrow a value the test knows is present; a miss fails the test with a message saying what was expected. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}

/** A string field of a parsed JSON object; fails the test when the value is not an object or the field is not a string. */
export function stringField(value: Json | { [k: string]: Json | undefined } | undefined, key: string): string {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`expected an object with a "${key}" field`);
  const field = value[key];
  if (typeof field !== "string") throw new Error(`expected "${key}" to be a string`);
  return field;
}

/** The `key` field of every object in a parsed JSON array; fails the test when the value is not an array. */
export function pluck(list: Json | undefined, key: string): (Json | undefined)[] {
  if (!Array.isArray(list)) throw new Error(`expected an array to take "${key}" from`);
  return list.map((item) => (item !== null && typeof item === "object" && !Array.isArray(item) ? item[key] : undefined));
}
