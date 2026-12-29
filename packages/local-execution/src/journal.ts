import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type EarlierRecord, restoreRecords, type WorkJournal } from "@nirvana/worker";
import { executionFolder, replaceFile } from "./lib/files.ts";

const RECORD = "record.json";

/** Leaves the workspace and the process where the environment looks for them. It can be repeated. */
function handOver(dataDir: string, { grant, workspace, process }: EarlierRecord): void {
  const folder = executionFolder(dataDir, grant.execution_id);
  const place = join(folder, "workspace.json");
  if (workspace && !existsSync(place)) replaceFile(place, JSON.stringify({ repo: grant.job.repo, workspace }));
  if (process) replaceFile(join(folder, "runs", "earlier.json"), JSON.stringify(process));
}

/** A file for each execution, in the folder of the execution. */
export const fileJournal = (dataDir: string): WorkJournal => ({
  async entries() {
    const root = join(dataDir, "executions");
    if (!existsSync(root)) return [];
    const files = readdirSync(root)
      .toSorted()
      .map((id) => join(root, id, RECORD))
      .filter((file) => existsSync(file));
    const { records, earlier } = restoreRecords(files.map((name) => ({ name, text: readFileSync(name, "utf8") })));
    for (const record of earlier) handOver(dataDir, record);
    return records;
  },
  async save(record) {
    replaceFile(join(executionFolder(dataDir, record.grant.execution_id), RECORD), JSON.stringify(record));
  },
  async remove(execution) {
    rmSync(executionFolder(dataDir, execution), { recursive: true, force: true });
  },
});
