// R4-U02: unchanged but for this line; the seq-free code model (../code) and driver; driver.ts also requires the
// reach counter noUsableIdLineConsumed (a line with no UUID v7 id consumed).
// S4-U08 u2a: S4-U06's runner, unchanged but for this header; it runs against ../spec (the R1 fixed model) and the
// code named by S4_PACKAGES (driver.ts: only its relative import paths changed, one directory deeper).
// Runner of unit S4-U06: checks the spec pins and assumes, then generates ITF traces of this unit's model (quint run
// --mbt, through quint-connect) and replays each against the real code with ./driver.ts, comparing the state after
// every step. Two campaigns, both part of the done evidence: the pinned instance's own `step` (traces in ../traces)
// and the steered `campaignStep` of ../spec/campaign.qnt (traces in ../traces/campaign). The run is red on the first
// divergence, on a failed pin or assume check, and when the campaigns together do not reach each code branch the red
// team found unreplayed (settle with lines pending, a partial-only window, an over-long line, a reserved-type line).
// Usage: [S4_PACKAGES=<checkout>/packages] bun driver/run.ts [--traces N] [--campaign-traces M] [--seed S] [--max-steps K]
// Last line: CONFORMANCE <green|red>: <N> traces, seed <S>, <M> steps
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { StateMismatchError, TraceReplayError, run } from "@firfi/quint-connect";
import { check, finish, makeDriver, PKG, reach, stats, traceActions, traceLog, traceRoot, type Obs } from "./driver.ts";

const UNIT = join(import.meta.dir, "..");
const SPEC = join(UNIT, "code");
const SCRATCH = join(UNIT, "tmp", "replay");
const TOOLS = join(import.meta.dir, "../../tools");

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    traces: { type: "string", default: "60" },
    "campaign-traces": { type: "string", default: "60" },
    seed: { type: "string", default: "20261218" },
    "max-steps": { type: "string", default: "30" },
  },
});
const seed = values.seed;
const maxSteps = Number(values["max-steps"]);

// every temporary file of quint and of the replay stays inside this unit
process.env.TMPDIR = join(UNIT, "tmp");
mkdirSync(process.env.TMPDIR, { recursive: true });
rmSync(SCRATCH, { recursive: true, force: true });
mkdirSync(SCRATCH, { recursive: true });
process.on("unhandledRejection", (e) => void stats.errors.push(`unhandled rejection: ${String(e)}`));

const done = (green: boolean): never => {
  for (const err of stats.errors) console.log(`driver error: ${err}`);
  console.log(`CONFORMANCE ${green ? "green" : "red"}: ${stats.traces} traces, seed ${seed}, ${stats.steps} steps`);
  process.exit(green ? 0 : 1);
};

// ---- the spec the traces come from must be the pinned one, with no unapproved assume
for (const cmd of [
  ["bash", join(TOOLS, "check_spec_pins.sh"), SPEC, "PINS.sha256", "model.qnt", "props.qnt", "instance.qnt", "campaign.qnt"],
  ["python3", join(TOOLS, "check_assumes.py"), SPEC, "PINS.sha256", "ASSUMES.tsv"],
]) {
  const r = Bun.spawnSync(cmd, { cwd: TOOLS, stdout: "pipe", stderr: "pipe" });
  console.log(`$ ${cmd.join(" ")}\n${r.stdout.toString()}${r.stderr.toString()}`.trimEnd());
  if (r.exitCode !== 0) {
    console.log(`pre-check failed (exit ${r.exitCode}): the run is invalid`);
    done(false);
  }
}
console.log(`code under test: ${PKG}`);

/** The compared variables that differ, session by session. */
function diff(expected: Obs, actual: Obs): string[] {
  const out: string[] = [];
  for (const s of Object.keys(expected)) {
    const e = expected[s];
    const a = actual[s];
    if (!e || !a) {
      out.push(`${s}: missing on one side`);
      continue;
    }
    for (const k of Object.keys(e) as (keyof typeof e)[]) {
      if (JSON.stringify(e[k]) !== JSON.stringify(a[k])) out.push(`${s}.${k}: model ${JSON.stringify(e[k])} code ${JSON.stringify(a[k])}`);
    }
  }
  return out;
}

const campaigns = [
  {
    name: "pinned",
    spec: join(SPEC, "instance.qnt"),
    main: "instance",
    step: undefined,
    n: Number(values.traces),
    dir: join(UNIT, "traces"),
  },
  {
    name: "campaign",
    spec: join(SPEC, "campaign.qnt"),
    main: "campaign",
    step: "campaignStep",
    n: Number(values["campaign-traces"]),
    dir: join(UNIT, "traces", "campaign"),
  },
];
let green = true;
for (const c of campaigns) {
  mkdirSync(c.dir, { recursive: true });
  // quint-connect replays every *.itf.json in the directory: drop the last run's traces (subdirectories stay)
  for (const f of readdirSync(c.dir)) if (f.endsWith(".itf.json")) rmSync(join(c.dir, f));
  const traceFile = (index: number) =>
    readdirSync(c.dir)
      .filter((f) => f.endsWith(".itf.json"))
      .sort()[index] ?? "?";
  const before = { traces: stats.traces, steps: stats.steps };
  console.log(
    `campaign ${c.name}: spec ${c.spec}, main ${c.main}, step ${c.step ?? "step"}, ${c.n} traces, max-steps ${maxSteps}, seed ${seed}, traces in ${c.dir}`,
  );
  try {
    const result = await run({
      spec: c.spec,
      main: c.main,
      ...(c.step ? { step: c.step } : {}),
      nTraces: c.n,
      maxSteps,
      maxSamples: Math.max(1000, c.n),
      seed,
      backend: "typescript",
      traceDir: c.dir,
      invariants: ["C9EveryLineOnce", "C10NothingAfterResult"],
      driver: makeDriver({ scratch: SCRATCH }),
      stateCheck: check,
    });
    if (result.tracesReplayed < 2) green = false;
    console.log(`campaign ${c.name}: replayed ${result.tracesReplayed} traces (${stats.steps - before.steps} steps)`);
  } catch (e) {
    green = false;
    console.log(`FIRST DIVERGENCE (campaign ${c.name})`);
    if (e instanceof StateMismatchError) {
      console.log(
        `trace ${e.traceIndex} (${traceFile(e.traceIndex)}), step ${e.stepIndex}, action ${traceActions().at(-1) ?? "?"}: state mismatch`,
      );
      for (const line of diff(e.expected as Obs, e.actual as Obs)) console.log(`  ${line}`);
      console.log(`  model (compared variables): ${JSON.stringify(e.expected)}`);
      console.log(`  code  (compared variables): ${JSON.stringify(e.actual)}`);
    } else if (e instanceof TraceReplayError) {
      console.log(`trace ${e.traceIndex} (${traceFile(e.traceIndex)}), step ${e.stepIndex}, action ${e.action}: ${e.message}`);
      console.log(`  cause: ${String(e.cause)}`);
    } else {
      console.log(`run failed: ${String(e)}`);
    }
    console.log(`  actions replayed in this trace: ${traceActions().join(" ")}`);
    console.log(`  daemon log of this trace: ${traceLog().join(" | ") || "(empty)"}`);
    console.log(`  scratch kept: ${traceRoot() ?? "none"}`);
  } finally {
    await finish(!green);
  }
  if (!green) break;
}
console.log(`children started and stopped: ${stats.pids.length}`);
console.log(
  `replayed steps by action: ${Object.entries(stats.counts)
    .map(([a, n]) => `${a}=${n}`)
    .join(" ")}`,
);
console.log(
  `reached: ${Object.entries(reach)
    .map(([k, n]) => `${k}=${n}`)
    .join(" ")}`,
);
if (green && stats.errors.length > 0) green = false;
if (green)
  for (const [k, n] of Object.entries(reach))
    if (n === 0) {
      console.log(`NOT REACHED: ${k}: the campaigns never replayed this code branch`);
      green = false;
    }
done(green);
