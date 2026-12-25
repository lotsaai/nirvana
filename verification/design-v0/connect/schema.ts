import { Database } from "bun:sqlite";
import { deepStrictEqual, equal, ok, throws } from "node:assert/strict";
import { join } from "node:path";
import { readdirSync, readFileSync } from "node:fs";
import { models, REFUSAL } from "../../../packages/nirvanad/src/features/contract";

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

// §§5.2, 5.4, 5.15: check declared fields too. Optional extensions may never appear in a sampled trace.
const differences: string[] = [];
function fields(label: string, schema: { properties: object }, names: string) {
  const allowed = new Set(names.split(" ").filter(Boolean));
  for (const name of Object.keys(schema.properties)) {
    if (!allowed.delete(name)) differences.push(`${label}: unexpected ${name}`);
  }
  for (const name of allowed) differences.push(`${label}: missing ${name}`);
}
const tags = "os arch agents type gpu role";
const work = "title prompt repo base_ref required_tags priority weight idle_timeout";
const job = `id ${work} target_pr target_branch`;
const comment = "id job_id author text created_at";
const grant = models.acquired.properties.leases.items;
const resume = grant.properties.resume;
fields("registration", models.socketQuery, "version tags capacity");
fields("lease_acquire", models.leaseAcquire, "tags capacity slots execution_ids");
fields("worker tags", models.leaseAcquire.properties.tags, tags);
fields("claim response", models.acquired, "lease_ttl notify_interval leases");
fields("grant", grant, "lease_id execution_id expires_at job resume publishing");
fields("grant.job", grant.properties.job, job);
fields("required tags", grant.properties.job.properties.required_tags, tags);
fields("grant.publishing", grant.properties.publishing, "execution_id publication branch commit pr");
fields("grant.resume", resume, "reply question agent_session_id execution_id");
fields("grant.resume.reply", resume.properties.reply, "id text");
fields("grant.resume.question", resume.properties.question, "id text branch commit execution_id");
fields("lease_renew response", models.renewed, "expires_at cancelling");
fields("report response", models.accepted, "cancelling");
fields("refusal", models.refused, "refusal");
deepStrictEqual(
  new Set(REFUSAL),
  new Set(["stale_lease", "lease_expired", "not_connected", "bad_terminal", "no_such_execution", "bad_request"]),
);
fields("job_started", models.jobStarted, "agent agent_session_id workspace");
fields("workspace", models.jobStarted.properties.workspace, "driver path branch repoPath baseSha baseRef");
fields("job_publishing", models.jobPublishing, "");
fields("branch_pushed", models.branchPushed, "branch commit");
fields("job_published", models.jobPublished, "branch commit pr");
deepStrictEqual(
  new Set(models.jobFinished.anyOf.map((o) => o.properties.reason.const)),
  new Set(["completed", "failed", "cancelled", "input_required"]),
);
for (const outcome of models.jobFinished.anyOf) {
  const reason = outcome.properties.reason.const;
  const extra = reason === "completed" ? "pr commit" : reason === "input_required" ? "pr question" : "";
  fields(`job_finished.${reason}`, outcome, `agent job reason summary usage agent_session_id ${extra}`);
}
for (const request of models.createJob.anyOf) {
  fields("create job", request, `key ${work} ${"target_pr" in request.properties ? "target_pr" : "target_branch"}`);
}
fields("create response", models.createdJob, "id");
fields("reply", models.replyCall, "text key");
fields("resume", models.resumeCall, "key");
fields("reply response", models.createdReply, "id");
fields("job detail", models.jobDetail, "job executions");
fields("job", models.jobDetail.properties.job, `${job} key reply_id status created_at`);
fields("job list", models.jobList, "jobs next");
const queries = new Map(Object.entries<object>(models));
for (const name of ["jobQuery", "questionQuery", "commentQuery", "workerQuery", "listQuery"]) {
  const schema = queries.get(name);
  if (!schema) {
    if (name !== "listQuery") differences.push(`missing ${name}`);
    continue;
  }
  ok("properties" in schema && schema.properties !== null && typeof schema.properties === "object", name);
  fields(name, { properties: schema.properties }, "after limit");
}
fields("questions", models.questionList, "questions next");
fields("question comment", models.questionList.properties.questions.items, comment);
fields("comments", models.commentList, "comments next");
fields("comment", models.commentList.properties.comments.items, comment);
fields("workers", models.workerList, "workers next");
fields("worker", models.workerList.properties.workers.items, "id host active version tags capacity jobs");
if (differences.length) throw new Error(`v0 API contract differs from §§5.2, 5.4 and 5.15:\n${differences.join("\n")}`);
console.log("PASS v0 API field contracts");
