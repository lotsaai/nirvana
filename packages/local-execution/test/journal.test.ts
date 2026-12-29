import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executionId } from "@nirvana/wire";
import { fileJournal } from "../src/journal.ts";
import { executionFolder } from "../src/lib/files.ts";
import { EARLIER, execution } from "../../worker/test/earlier-record.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
async function journalWith(record: object) {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-journal-"));
  dirs.push(dataDir);
  const folder = executionFolder(dataDir, execution);
  await Bun.write(join(folder, "record.json"), JSON.stringify(record));
  return { journal: fileJournal(dataDir), folder };
}

test("the process and the workspace of the version before are put where the environment looks for them", async () => {
  const { journal, folder } = await journalWith(EARLIER);
  const [record] = await journal.entries();
  expect(JSON.parse(await readFile(join(folder, "runs/earlier.json"), "utf8"))).toEqual(EARLIER.process);
  expect(JSON.parse(await readFile(join(folder, "workspace.json"), "utf8"))).toEqual({
    repo: EARLIER.grant.job.repo,
    workspace: EARLIER.workspace,
  });
  if (!record) throw new Error("expected a record");
  const place = join(folder, "workspace.json");
  await Bun.write(place, "new owner's workspace");
  expect(await journal.entries()).toEqual([record]);
  expect(await readFile(place, "utf8")).toBe("new owner's workspace");
  expect(JSON.parse(await readFile(join(folder, "runs/earlier.json"), "utf8"))).toEqual(EARLIER.process);
  await journal.save(record);
  expect(await journal.entries()).toEqual([record]);
});

test("a record of a later version stops the worker before anything is changed", async () => {
  const record = { ...EARLIER, format: 3 };
  const { journal, folder } = await journalWith(record);
  await expect(journal.entries()).rejects.toThrow("Nothing was changed");
  expect(await readFile(join(folder, "record.json"), "utf8")).toBe(JSON.stringify(record));
  expect([existsSync(join(folder, "runs")), existsSync(join(folder, "workspace.json"))]).toEqual([false, false]);
});

test("a new journal is empty, restores executions in UUID order and removes only the selected one", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-journal-"));
  dirs.push(dataDir);
  const journal = fileJournal(dataDir);
  expect(await journal.entries()).toEqual([]);
  const later = executionId("01950000-0001-7000-8000-000000000001");
  for (const id of [later, execution]) {
    await Bun.write(
      join(executionFolder(dataDir, id), "record.json"),
      JSON.stringify({ ...EARLIER, grant: { ...EARLIER.grant, execution_id: id } }),
    );
  }
  const ids = async () => (await journal.entries()).map((r) => r.grant.execution_id);
  expect(await ids()).toEqual([execution, later]);
  await journal.remove(execution);
  await journal.remove(execution);
  expect(existsSync(executionFolder(dataDir, execution))).toBe(false);
  expect(await ids()).toEqual([later]);
});
