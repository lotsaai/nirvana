import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { executionId } from "@nirvana/wire";
import { fileJournal, localEnvironment, openDatabase } from "../src/index.ts";
import { executionFolder } from "../src/lib/files.ts";
import { forgetProcess, localRunRef, recordedProcess, rememberProcess } from "../src/processes.ts";
import { type ExecutionRecord, restoreRecords, runRef, snapshotRef } from "@nirvana/worker";
import { EARLIER, execution } from "../../worker/test/earlier-record.ts";

const dirs: string[] = [];
afterEach(async () => {
  // Release transient SQLite statements before deleting the database on Windows.
  if (process.platform === "win32") Bun.gc(true);
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function journalWith(record: object) {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-journal-"));
  dirs.push(dataDir);
  const folder = executionFolder(dataDir, execution);
  await Bun.write(join(folder, "record.json"), JSON.stringify(record));
  return { dataDir, folder };
}

test("the process and the workspace of the version before are put where the environment looks for them", async () => {
  const { dataDir, folder } = await journalWith(EARLIER);
  const client = openDatabase(dataDir);
  const journal = fileJournal(client, dataDir);
  const environment = localEnvironment(client, { dataDir });
  let persisted: ExecutionRecord;
  try {
    const [record] = await journal.entries();
    expect(JSON.parse(await readFile(join(folder, "runs/earlier.json"), "utf8"))).toEqual(EARLIER.process);
    expect(JSON.parse(await readFile(join(folder, "workspace.json"), "utf8"))).toEqual({
      repo: EARLIER.grant.job.repo,
      workspace: EARLIER.workspace,
    });
    if (!record?.jobRun) throw new Error("expected a record with a recovered run");
    const run = localRunRef(record.jobRun.ref);
    expect(recordedProcess(drizzle(client), dataDir, run)).toEqual(EARLIER.process);
    const place = join(folder, "workspace.json");
    await Bun.write(place, "new owner's workspace");
    expect(await journal.entries()).toEqual([record]);
    expect(await readFile(place, "utf8")).toBe("new owner's workspace");
    expect(recordedProcess(drizzle(client), dataDir, run)).toEqual(EARLIER.process);
    await journal.save(record);
    persisted = record;
  } finally {
    client.close();
  }
  await expect(journal.entries()).rejects.toThrow();
  await expect(environment.stop(runRef(`${execution}/job/earlier`))).rejects.toThrow();
  using restarted = openDatabase(dataDir);
  expect(await fileJournal(restarted, dataDir).entries()).toEqual([persisted]);
  expect(recordedProcess(drizzle(restarted), dataDir, localRunRef(runRef(`${execution}/job/earlier`)))).toEqual(EARLIER.process);
  expect(existsSync(join(folder, "record.json"))).toBe(false);
});

test("a record of a later version stops the worker before anything is changed", async () => {
  const record = { ...EARLIER, format: 3 };
  const { dataDir, folder } = await journalWith(record);
  using client = openDatabase(dataDir);
  const journal = fileJournal(client, dataDir);
  await expect(journal.entries()).rejects.toThrow("Nothing was changed");
  expect(await readFile(join(folder, "record.json"), "utf8")).toBe(JSON.stringify(record));
  expect([existsSync(join(folder, "runs")), existsSync(join(folder, "workspace.json"))]).toEqual([false, false]);
});

const later = executionId("01950000-0001-7000-8000-000000000001");
const laterRecord = { ...EARLIER, grant: { ...EARLIER.grant, execution_id: later } };
const [laterCurrent] = restoreRecords([{ name: "fixture", text: JSON.stringify(laterRecord) }]).records;
if (!laterCurrent) throw new Error("expected a current fixture");

test.each([
  ["truncated", '{"grant":'],
  ["missing fields", JSON.stringify({ process: null })],
  ["nested job usage", JSON.stringify({ ...laterRecord, job: { ...EARLIER.job, usage: { input_tokens: 1 } } })],
  ["wrong execution directory", JSON.stringify(EARLIER)],
  ["nested process identity", JSON.stringify({ ...laterRecord, process: { pid: 4711, group: 4711, start: "12", startSinceBoot: 34 } })],
  ["foreign run execution", JSON.stringify({ ...laterCurrent, jobRun: { ref: `${execution}/job/a`, stopReason: null } })],
  ["wrong run role", JSON.stringify({ ...laterCurrent, publishingRun: { ref: `${later}/job/a`, stopReason: null } })],
  ["malformed run ID", JSON.stringify({ ...laterCurrent, jobRun: { ref: `${later}/job/..\\a`, stopReason: null } })],
])("a %s legacy record prevents importing or removing every legacy record", async (_, contents) => {
  const { dataDir, folder } = await journalWith(EARLIER);
  using client = openDatabase(dataDir);
  const journal = fileJournal(client, dataDir);
  const validPath = join(folder, "record.json");
  const damagedPath = join(executionFolder(dataDir, later), "record.json");
  await Bun.write(damagedPath, contents);

  await expect(journal.entries()).rejects.toThrow("Nothing was changed");
  expect(await readFile(validPath, "utf8")).toBe(JSON.stringify(EARLIER));
  expect(await readFile(damagedPath, "utf8")).toBe(contents);
  expect(existsSync(join(folder, "workspace.json"))).toBe(false);
  expect(existsSync(join(folder, "runs"))).toBe(false);

  // With the input files removed, no imported executions should be visible.
  await rm(validPath);
  await rm(damagedPath);
  expect(await journal.entries()).toEqual([]);
});

test("an invalid current record blocks recovery before valid legacy records are imported", async () => {
  const { dataDir, folder } = await journalWith(EARLIER);
  using db = openDatabase(dataDir);
  const journal = fileJournal(db, dataDir);
  const { records } = restoreRecords([{ name: "fixture", text: JSON.stringify(EARLIER) }]);
  const [valid] = records;
  if (!valid) throw new Error("expected a record");
  const damaged = JSON.stringify({
    ...valid,
    grant: { ...valid.grant, execution_id: later },
    baseline: { ref: "snapshot", facts: { differsFromBase: true, deletedFromBase: [false] } },
  });
  db.run("INSERT INTO executions (id, record) VALUES (?, ?)", [later, damaged]);

  await expect(journal.entries()).rejects.toThrow("Nothing was changed");
  expect(await readFile(join(folder, "record.json"), "utf8")).toBe(JSON.stringify(EARLIER));
  expect(existsSync(join(folder, "workspace.json"))).toBe(false);
  expect(db.query("SELECT id, record FROM executions").all()).toEqual([{ id: later, record: damaged }]);
});

test("a database record cannot resume another execution", async () => {
  const { dataDir } = await journalWith(EARLIER);
  using db = openDatabase(dataDir);
  const journal = fileJournal(db, dataDir);
  await journal.entries();
  db.run("UPDATE executions SET id = ?", [later]);
  await expect(journal.entries()).rejects.toThrow("execution ID does not match");
});

test("a foreign run reference cannot be saved or recovered from the database", async () => {
  const { dataDir } = await journalWith(EARLIER);
  using db = openDatabase(dataDir);
  const journal = fileJournal(db, dataDir);
  const [record] = await journal.entries();
  if (!record) throw new Error("expected a record");
  const damaged = { ...record, jobRun: { ref: runRef(`${later}/job/a`), stopReason: null } };

  await expect(journal.save(damaged)).rejects.toThrow("invalid job run reference");
  expect(await journal.entries()).toEqual([record]);

  db.run("UPDATE executions SET record = ? WHERE id = ?", [JSON.stringify(damaged), execution]);
  await expect(journal.entries()).rejects.toThrow("invalid job run reference");
});

test("recovery preserves full workspace facts from a publication snapshot", async () => {
  const { dataDir } = await journalWith(EARLIER);
  using client = openDatabase(dataDir);
  const journal = fileJournal(client, dataDir);
  const [record] = await journal.entries();
  if (!record || !record.workspace) throw new Error("expected a record with a workspace");
  const facts = {
    differsFromBase: true,
    deletedFromBase: ["removed.ts"],
    uncommittedPaths: ["updated.ts"],
    untrackedPaths: [],
    conflictedPaths: [],
    branchTip: record.workspace.baseSha,
    head: { commit: record.workspace.baseSha, message: "baseline", isDescendantOfBase: true },
  };
  await journal.save({ ...record, baseline: { ref: snapshotRef("snapshot"), facts } });
  const [restored] = await journal.entries();
  expect(restored?.baseline?.facts).toEqual(facts);
});

if (process.platform !== "win32") {
  test("opening an existing worker database makes its credentials private", async () => {
    const { dataDir } = await journalWith(EARLIER);
    openDatabase(dataDir).close();
    const path = join(dataDir, "worker.db");
    await chmod(path, 0o644);
    openDatabase(dataDir).close();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
}

test("a new journal is empty, restores executions in UUID order and removes only the selected one", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-journal-"));
  dirs.push(dataDir);
  using client = openDatabase(dataDir);
  const db = drizzle(client);
  const journal = fileJournal(client, dataDir);
  expect(await journal.entries()).toEqual([]);
  for (const id of [later, execution]) {
    await Bun.write(
      join(executionFolder(dataDir, id), "record.json"),
      JSON.stringify({ ...EARLIER, grant: { ...EARLIER.grant, execution_id: id } }),
    );
  }
  const ids = async () => (await journal.entries()).map((r) => r.grant.execution_id);
  expect(await ids()).toEqual([execution, later]);
  const first = localRunRef(runRef(`${execution}/job/a`));
  const publishing = localRunRef(runRef(`${execution}/publishing/b`));
  const survivor = localRunRef(runRef(`${later}/job/a`));
  const identity = { pid: 121, group: 121, start: 123456, startSinceBoot: 1000 };
  for (const ref of [first, publishing, survivor]) rememberProcess(db, ref, identity);
  await journal.remove(execution);
  await journal.remove(execution);
  expect(existsSync(executionFolder(dataDir, execution))).toBe(false);
  expect(await ids()).toEqual([later]);
  expect(recordedProcess(db, dataDir, first)).toBeNull();
  expect(recordedProcess(db, dataDir, publishing)).toBeNull();
  expect(recordedProcess(db, dataDir, survivor)).toEqual(identity);
});

test("forgetting one process leaves another recoverable after a restart", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-identities-"));
  dirs.push(dataDir);
  const first = localRunRef(runRef(`${execution}/job/a`));
  const second = localRunRef(runRef(`${execution}/publishing/b`));
  const identity = { pid: 121, group: 121, start: 123456, startSinceBoot: 1000 };
  {
    using client = openDatabase(dataDir);
    const db = drizzle(client);
    rememberProcess(db, first, identity);
    rememberProcess(db, second, { ...identity, pid: 122 });
    forgetProcess(db, dataDir, first);
  }
  using restarted = openDatabase(dataDir);
  const db = drizzle(restarted);
  expect(recordedProcess(db, dataDir, first)).toBeNull();
  expect(recordedProcess(db, dataDir, second)).toEqual({ ...identity, pid: 122 });
});

test("existing SQLite process records survive worker database initialization", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-journal-"));
  dirs.push(dataDir);
  const ref = runRef(`${execution}/job/a`);
  const identity = { pid: 121, group: 121, start: 123456, startSinceBoot: 1000 };
  {
    using db = new Database(join(dataDir, "worker.db"));
    migrate(drizzle(db), { migrationsFolder: join(import.meta.dir, "../drizzle") });
    db.run("INSERT INTO processes (ref, identity) VALUES (?, ?)", [ref, JSON.stringify(identity)]);
  }
  using client = openDatabase(dataDir);
  expect(recordedProcess(drizzle(client), dataDir, localRunRef(ref))).toEqual(identity);
});

function processWriter(dataDir: string, first: number, count: number, waitForLock = false) {
  return Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { Database, SQLiteError } from "bun:sqlite";
        import { join } from "node:path";
        import { drizzle } from "drizzle-orm/bun-sqlite";
        import { openDatabase } from "../src/database.ts";
        import { localRunRef, rememberProcess } from "../src/processes.ts";
        const [dir, execution, first, count, waitForLock] = process.argv.slice(1);
        using client = openDatabase(dir);
        const db = drizzle(client);
        if (waitForLock === "1") {
          console.log("opened");
          for await (const _ of console) break;
          using probe = new Database(join(dir, "worker.db"), { strict: true });
          probe.run("PRAGMA busy_timeout = 0");
          let locked = false;
          try {
            probe.run("BEGIN IMMEDIATE");
            probe.run("ROLLBACK");
          } catch (error) {
            locked = error instanceof SQLiteError && error.code === "SQLITE_BUSY";
          }
          if (!locked) throw new Error("expected parent write lock to hold worker.db");
          console.log("contending");
        }
        for (let i = Number(first); i < Number(first) + Number(count); i++) {
          rememberProcess(db, localRunRef(execution + "/job/" + i), { pid: i + 1, group: 1, start: 1, startSinceBoot: 1 });
        }
      `,
      dataDir,
      execution,
      String(first),
      String(count),
      waitForLock ? "1" : "0",
    ],
    { cwd: import.meta.dir, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
}

test("process writes wait for a concurrent SQLite writer and preserve the journal", async () => {
  const { dataDir } = await journalWith(EARLIER);
  using client = openDatabase(dataDir);
  const db = drizzle(client);
  const journal = fileJournal(client, dataDir);
  const [record] = await journal.entries();
  if (!record) throw new Error("expected a record");
  using blocker = openDatabase(dataDir);
  expect(blocker.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(blocker.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  const child = processWriter(dataDir, 0, 32, true);
  try {
    const reader = child.stdout.getReader();
    const opened = await reader.read();
    expect(new TextDecoder().decode(opened.value)).toBe("opened\n");
    blocker.run("BEGIN IMMEDIATE");
    await child.stdin.write("go\n");
    await child.stdin.flush();
    const contending = await reader.read();
    expect(new TextDecoder().decode(contending.value)).toBe("contending\n");
    expect(await journal.entries()).toEqual([record]);
    blocker.run("COMMIT");
    for (let i = 0; i < 32; i++) await journal.save(record);
    expect(await new Response(child.stderr).text()).toBe("");
    expect(await child.exited).toBe(0);
    expect(await journal.entries()).toEqual([record]);
    for (let i = 0; i < 32; i++) {
      expect(recordedProcess(db, dataDir, localRunRef(runRef(`${execution}/job/${i}`)))?.pid).toBe(i + 1);
    }
  } finally {
    child.kill();
    await child.exited;
  }
});

test("independent processes can initialize the same new worker database", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-journal-"));
  dirs.push(dataDir);
  const children = Array.from({ length: 4 }, (_, i) => processWriter(dataDir, i, 1));
  const results = await Promise.all(children.map(async (child) => [await child.exited, await new Response(child.stderr).text()]));
  expect(results).toEqual(children.map(() => [0, ""]));
  using client = openDatabase(dataDir);
  const db = drizzle(client);
  for (let i = 0; i < children.length; i++) {
    expect(recordedProcess(db, dataDir, localRunRef(runRef(`${execution}/job/${i}`)))?.pid).toBe(i + 1);
  }
});
