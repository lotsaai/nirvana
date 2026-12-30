import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { executionId } from "@nirvana/wire";
import { runRef } from "@nirvana/worker";
import { openDatabase } from "../src/database.ts";
import { localEnvironment } from "../src/environment.ts";
import { executionFolder } from "../src/lib/files.ts";

test("the worker reads the nested native Pi session instead of the staged checkpoint", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "native-session-"));
  try {
    using client = openDatabase(dataDir);
    const execution = executionId("01950000-0000-7000-8000-000000000001");
    const session = "pi-session";
    const staged = join(executionFolder(dataDir, execution), "sessions", "job");
    const directory = join(dataDir, "custom", "workspace");
    const path = `nested/2026_${session}.jsonl`;
    const native = join(directory, path);
    mkdirSync(dirname(native), { recursive: true });
    mkdirSync(staged, { recursive: true });
    writeFileSync(`${staged}.json`, JSON.stringify({ agent: "pi", directory, session }));
    writeFileSync(join(staged, "old.jsonl"), "stale checkpoint\n");
    writeFileSync(native, "current transcript\n");
    utimesSync(native, 2, 2);

    const environment = localEnvironment(client, { dataDir });
    const ref = runRef(`${execution}/job/native-run`);
    expect(await environment.lastWrite(ref)).toBe(2000);
    const files = await environment.transcript(execution, session);
    expect(files.map((file) => file.path)).toEqual([path]);
    const [file] = files;
    if (!file) throw new Error("no native transcript");
    expect(Buffer.concat(await Array.fromAsync(file.content.open())).toString()).toBe("current transcript\n");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("native transcript collection does not fall back to a restored continuation checkpoint", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "native-continuation-"));
  try {
    using client = openDatabase(dataDir);
    const execution = executionId("01950000-0000-7000-8000-000000000001");
    const environment = localEnvironment(client, { dataDir });
    await environment.restoreSession(
      execution,
      (async function* () {
        yield {
          path: "old.jsonl",
          parts: (async function* () {
            yield Buffer.from("pre-reply checkpoint\n");
          })(),
        };
      })(),
    );
    expect(await environment.transcript(execution, "continued-session")).toEqual([]);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

if (process.platform !== "win32") {
  test("destroying an execution removes read-only subdirectories left in its folders", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "readonly-cleanup-"));
    const execution = executionId("01950000-0000-7000-8000-000000000001");
    const locked = join(executionFolder(dataDir, execution), "sessions", "readonly-cache");
    try {
      using client = openDatabase(dataDir);
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, "artifact.txt"), "cached");
      chmodSync(locked, 0o555);
      const environment = localEnvironment(client, { dataDir });
      await environment.destroy(execution);
      expect(existsSync(locked)).toBe(false);
    } finally {
      if (existsSync(locked)) chmodSync(locked, 0o755);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
}
