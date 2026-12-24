import { deepStrictEqual, equal } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture } from "./fixture.ts";
import { generatedTraces, generators, maxSteps, replay, scenarios } from "./ledger.ts";

const work = mkdtempSync(join(tmpdir(), "nirvana-ledger-"));
const output = join(import.meta.dir, "traces");

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

async function states(file: string) {
  const trace: JsonValue = await Bun.file(file).json();
  if (!trace || typeof trace !== "object" || Array.isArray(trace) || !Array.isArray(trace.states)) {
    throw new Error(`Expected ITF states in ${file}`);
  }
  return trace.states;
}

async function snapshots(file: string, module: "Race" | "Replay") {
  const prefix = `${module}::Ledger::`;
  return (await states(file)).map((state) => {
    if (!state || typeof state !== "object" || Array.isArray(state)) throw new Error(`Invalid ITF state in ${file}`);
    const fields = Object.entries(state).filter(([k]) => k.startsWith(prefix));
    const row = Object.fromEntries(fields.map(([k, v]) => [k.slice(prefix.length), v]));
    deepStrictEqual(Object.keys(row).sort(), ["answer", "asked", "before", "job", "now", "objects", "received"]);
    return row;
  });
}
try {
  // A refusal on the first live claim must not hide invalid later model steps.
  execFileSync("quint", ["test", "Replay.qnt", "--seed", "0x103", "--max-samples", "1", "--backend", "typescript"], {
    cwd: import.meta.dir,
    stdio: "inherit",
  });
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
  for (const name of ["publicationTest", "delayedStartTest"] as const) {
    const count = await replay(name, fixture(name));
    console.log(`${name} matched the fixture through all ${count} snapshots`);
  }
  for (const generator of generators) {
    const trace = (index: number | "{seq}") => join(work, `${generator}-${index}.itf.json`);
    execFileSync(
      "quint",
      [
        "run",
        "Replay.qnt",
        "--mbt",
        "--backend",
        "typescript",
        "--seed",
        "0x103",
        "--init",
        "reset",
        "--step",
        generator === "generated" ? "explore" : generator,
        "--max-steps",
        String(maxSteps),
        "--max-samples",
        String(generatedTraces),
        "--n-traces",
        String(generatedTraces),
        "--invariants",
        "safeApi",
        "--out-itf",
        trace("{seq}"),
        "--verbosity",
        "0",
      ],
      { cwd: import.meta.dir, stdio: "inherit" },
    );
    for (let index = 0; index < generatedTraces; index++) {
      const rows = await states(trace(index));
      equal(rows.length, maxSteps + 1, `${generator} trace ${index}: incomplete model trace`);
      for (const [step, row] of rows.entries()) {
        if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`${generator} trace ${index}: invalid state`);
        const command = row.command;
        if (!command || typeof command !== "object" || Array.isArray(command))
          throw new Error(`${generator} trace ${index}: missing command`);
        equal(command.tag === "Reset", step === 0, `${generator} trace ${index}: reset at wrong step`);
      }
    }
    equal(await Bun.file(trace(generatedTraces)).exists(), false, `${generator}: unexpected additional trace`);
    console.log(`${generator}: ${generatedTraces} complete model traces of ${maxSteps + 1} states`);
  }
  if (process.argv[2] === "export") {
    mkdirSync(output, { recursive: true });
    for (const name of scenarios) copyFileSync(join(work, name, "trace_0.itf.json"), join(output, `${name}.itf.json`));
    console.log(`Exported checked traces to ${output}`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
