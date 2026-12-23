import { deepStrictEqual, equal } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./fixture.ts";
import { replay, scenarios } from "./ledger.ts";

const work = mkdtempSync(join(tmpdir(), "nirvana-ledger-"));
const output = join(import.meta.dir, "traces");

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

async function snapshots(file: string, module: "Race" | "Replay") {
  const trace: JsonValue = await Bun.file(file).json();
  if (!trace || typeof trace !== "object" || Array.isArray(trace) || !Array.isArray(trace.states)) {
    throw new Error(`Expected ITF states in ${file}`);
  }
  const prefix = `${module}::Ledger::`;
  return trace.states.map((state: JsonValue) => {
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error(`Invalid ITF state in ${file}`);
    const fields = Object.entries(state).filter(([k]) => k.startsWith(prefix));
    const row = Object.fromEntries(fields.map(([k, v]) => [k.slice(prefix.length), v]));
    deepStrictEqual(Object.keys(row).sort(), ["answer", "asked", "before", "job", "now", "received"]);
    return row;
  });
}
try {
  // Generate the reviewed scenarios together. Connect's named-test API takes one name per call.
  execFileSync(
    "quint",
    [
      "test",
      "../model/Race.qnt",
      "--match",
      `^(${scenarios.join("|")})$`,
      "--seed",
      "0x103",
      "--max-samples",
      "1",
      "--backend",
      "typescript",
      "--out-itf",
      join(work, "{test}.itf.json"),
    ],
    { cwd: import.meta.dir, stdio: "inherit" },
  );
  for (const name of scenarios) {
    const dir = join(work, name);
    const count = await replay(name, fixture(name), dir);
    const wrapped = await snapshots(join(dir, "trace_0.itf.json"), "Replay");
    equal(wrapped.length, count);
    deepStrictEqual(wrapped, await snapshots(join(work, `${name}.itf.json`), "Race"));
    console.log(`${name} matched the fixture and all ${count} original Ledger snapshots`);
  }
  if (process.argv[2] === "export") {
    mkdirSync(output, { recursive: true });
    for (const name of scenarios) copyFileSync(join(work, name, "trace_0.itf.json"), join(output, `${name}.itf.json`));
    console.log(`Exported checked traces to ${output}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
