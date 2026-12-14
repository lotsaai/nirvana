import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, migrateDb, openControlDb, openSqlite, tasks, workers } from "@nirvana/db";
import { newId } from "@nirvana/protocol";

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

export function addWorker(
  db: ReturnType<typeof memDb>["db"],
  o: Partial<typeof workers.$inferInsert> = {},
): string {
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
