import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import type { ExecutionId } from "@nirvana/wire";
import { executions, processes } from "./schema.ts";
import { type EarlierRecord, type ExecutionRecord, restoreRecords, type RunRef, type WorkJournal } from "@nirvana/worker";
import { executionFolder, removeTree, replaceFile } from "./lib/files.ts";
import { isProcessIdentity } from "./process-identity.ts";
import { localRunRef } from "./processes.ts";

const RECORD = "record.json";

function checkRunRef(execution: ExecutionId, role: "job" | "publishing", ref: RunRef | undefined): void {
  if (ref === undefined) return;
  try {
    const parts = localRunRef(ref);
    if (parts.execution !== execution || parts.role !== role) throw new Error("reference does not match its execution and role");
  } catch (cause) {
    throw new Error(`${execution} has an invalid ${role} run reference. Nothing was changed.`, { cause });
  }
}

function checkRunRefs({ grant, jobRun, publishingRun }: ExecutionRecord): void {
  checkRunRef(grant.execution_id, "job", jobRun?.ref);
  checkRunRef(grant.execution_id, "publishing", publishingRun?.ref);
}

/** Leaves the workspace and the process where the environment looks for them. It can be repeated. */
function handOver(dataDir: string, { grant, workspace, process }: EarlierRecord): void {
  const folder = executionFolder(dataDir, grant.execution_id);
  const place = join(folder, "workspace.json");
  if (workspace && !existsSync(place)) replaceFile(place, JSON.stringify({ repo: grant.job.repo, workspace }));
  if (process) replaceFile(join(folder, "runs", "earlier.json"), JSON.stringify(process));
}

export function fileJournal(client: Database, dataDir: string): WorkJournal {
  const db = drizzle(client);
  return {
    async entries() {
      const root = join(dataDir, "executions");
      const files = existsSync(root)
        ? readdirSync(root)
            .map((id) => join(root, id, RECORD))
            .filter((file) => existsSync(file))
        : [];
      const saved = db.select().from(executions).orderBy(executions.id).all();
      const entries = saved.map(({ id, record }) => ({ name: id, text: record }));
      const current = restoreRecords(entries);
      if (current.earlier.length) throw new Error("worker.db contains a legacy execution record. Nothing was changed.");
      if (current.records.some(({ grant }, index) => grant.execution_id !== saved[index]?.id)) {
        throw new Error("worker.db execution ID does not match its record. Nothing was changed.");
      }
      for (const record of current.records) checkRunRefs(record);
      if (!files.length) return current.records;

      // A crash after the import can leave both copies. Never replay the older one over a newer report.
      const previous = restoreRecords(files.map((name) => ({ name, text: readFileSync(name, "utf8") })));
      if (previous.records.some(({ grant }, index) => join(executionFolder(dataDir, grant.execution_id), RECORD) !== files[index])) {
        throw new Error("Legacy execution ID does not match its directory. Nothing was changed.");
      }
      for (const record of previous.records) checkRunRefs(record);
      for (const { grant, process } of previous.earlier) {
        if (process !== null && !isProcessIdentity(process)) {
          throw new Error(`${grant.execution_id} has an invalid legacy process identity. Nothing was changed.`);
        }
      }
      const known = new Set(saved.map(({ id }) => id));
      for (const record of previous.earlier) {
        if (!known.has(record.grant.execution_id)) handOver(dataDir, record);
      }
      db.transaction((tx) => {
        for (const record of previous.records) {
          tx.insert(executions)
            .values({ id: record.grant.execution_id, record: JSON.stringify(record) })
            .onConflictDoNothing()
            .run();
        }
      });
      for (const file of files) rmSync(file);
      return [...current.records, ...previous.records.filter((record) => !known.has(record.grant.execution_id))].sort((a, b) =>
        a.grant.execution_id === b.grant.execution_id ? 0 : a.grant.execution_id < b.grant.execution_id ? -1 : 1,
      );
    },
    async save(record) {
      checkRunRefs(record);
      const entry = { id: record.grant.execution_id, record: JSON.stringify(record) };
      db.insert(executions)
        .values(entry)
        .onConflictDoUpdate({ target: executions.id, set: { record: entry.record } })
        .run();
    },
    async remove(execution) {
      removeTree(executionFolder(dataDir, execution));
      db.transaction((tx) => {
        tx.delete(executions).where(eq(executions.id, execution)).run();
        tx.delete(processes)
          .where(sql`${processes.ref} GLOB ${`${execution}/*`}`)
          .run();
      });
    },
  };
}
