import { Database } from "bun:sqlite";
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";

const db = new Database(":memory:");
const migrations = Bun.argv[2] ?? join(import.meta.dir, "../../../packages/nirvanad/drizzle");
for (const file of readdirSync(migrations)
  .filter((f) => f.endsWith(".sql"))
  .sort())
  db.exec(readFileSync(join(migrations, file), "utf8"));
const tables = ["comments", "executions", "jobs", "leases", "workers"];
const actualTables = db
  .query<{ schema: string; name: string }, []>(`
  SELECT schema, name FROM pragma_table_list WHERE type != 'view'
  AND name NOT IN ('sqlite_schema', 'sqlite_temp_schema') ORDER BY schema, name
`)
  .all();
deepStrictEqual(
  actualTables,
  tables.map((name) => ({ schema: "main", name })),
  "§5.2 SQLite tables must match the design",
);
for (const table of tables) {
  const columns = db.query<{ name: string; type: string; pk: number; notnull: number }, []>(`PRAGMA table_info(${table})`).all();
  const primary = columns.filter((c) => c.pk);
  deepStrictEqual(
    primary.map((c) => c.name),
    ["id"],
    `§5.2 expected an id primary key in ${table}`,
  );
  equal(primary[0]?.type.toLowerCase(), "text");
  equal(primary[0]?.notnull, 1);
  ok(!columns.some((c) => /rowid|sequence|^seq$|fenc/iu.test(c.name)), `non-UUID ordering in ${table}`);
}
const indexes = db.query<{ name: string; unique: number; partial: number }, []>("PRAGMA index_list(leases)").all();
const protectedLease = indexes.some((index) => {
  if (!index.unique || !index.partial) return false;
  const columns = db.query<{ name: string }, [string]>("SELECT name FROM pragma_index_info(?)").all(index.name);
  return columns.length === 1 && columns[0]?.name === "job_id";
});
ok(protectedLease, "§5.2 missing unique unreleased lease per job");
db.exec(`INSERT INTO jobs(id,title,prompt,repo,created_at) VALUES('job','job','work','repo',0);
  INSERT INTO workers(id,host,token) VALUES('worker','host','token')`);
const lease = db.query("INSERT INTO leases(id,job_id,worker_id,expires_at,created_at) VALUES(?, 'job', 'worker', 1, 0)");
lease.run("first");
throws(() => lease.run("second"), /UNIQUE constraint failed: leases.job_id/u);
db.exec("UPDATE leases SET released_at=1, release_reason='reassigned'");
lease.run("second");
db.exec("UPDATE leases SET released_at=2, release_reason='finished' WHERE id='second'");
lease.run("third");
db.close();
console.log("PASS migration table inventory, primary keys and unreleased lease constraint");
