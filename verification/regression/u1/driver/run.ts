/**
 * S4-U09 conformance runner: S4-U05's runner on the RA' code model (spec/: S2-U17's code model, its props and the
 * rap_min instance). Before anything else it runs the pin check (check_spec_pins.sh) and the assume check
 * (check_assumes.py) on spec/; either failing makes the run red. Then one seed; every trace replayed through
 * driver.ts against the real nirvanad code ($S4_PACKAGES, default the repository's) with all 19 model variables
 * compared after every step:
 *   1. pinned: `quint run --mbt` of spec/rap_min.qnt with the model's own `step` (uniform picks);
 *   2. guided: spec/guided.qnt `guidedStep` (each argument from a subset of step's domain, biased to the holder);
 *   3. exhaust: spec/guided.qnt `exhaustStep` (claim, own renew, read, expiry check, any clock): uses up MAX_ATTEMPTS;
 *   4. twotask: spec/twotask.qnt (TASKS {1, 2}): one expiry check expires two leases, then fails a task at
 *      MAX_ATTEMPTS;
 *   5. clockback: spec/clockback.qnt: claim, clock to expiresAt, renew refused lease_expired, clock back, renew again,
 *      reads.
 *   6. foreign (R4-U01, F1 fixed): code/foreign.qnt: two sessions of task 1 on two leases; a batch holding an id stored
 *      under the first session is refused bad_frame, nothing stored; then fresh ids are stored.
 *   Every phase generates through quint-connect (TypeScript backend, deterministic for a seed) with `--invariants`
 *   all ten of props.qnt's invariants, so quint also checks them on every generated state.
 * The run is red unless every reply check and directed target was reached (REACH below) and trace coverage
 * (trace_coverage.sh with ../ACTIONS.txt over every replayed trace) is OK.
 *
 * Usage: [S4_PACKAGES=<packages dir>] bun verification/core/units/S4-U09/driver/run.ts [N_PER_PHASE] [SEED] [MAX_STEPS]
 * Last line: CONFORMANCE <green|red>: <N> traces, seed <S>, <M> steps
 */
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { run, StateMismatchError, TraceReplayError } from "@firfi/quint-connect";
import { closeCurrent, counters, driver, makeCheck, PKG, TASKS } from "./driver.ts";

const UNIT = join(import.meta.dir, "..");
const TOOLS = join(import.meta.dir, "../../tools");
const N = Number(process.argv[2] ?? 1000);
const SEED = process.argv[3] ?? "0x5409";
const MAX_STEPS = Number(process.argv[4] ?? 30);

// keep every temporary file of quint and the driver inside the unit directory (brief: never /tmp)
process.env["TMPDIR"] = join(UNIT, "tmp");
mkdirSync(join(UNIT, "tmp", "db"), { recursive: true });

const started = Date.now();
let green = true;
let replayed = 0;

// ---- 0. pins and assumes of the spec this run generates from
const SPEC = join(UNIT, "code");
const PINNED = ["model.qnt", "props.qnt", "rap_min.qnt", "guided.qnt", "twotask.qnt", "clockback.qnt", "foreign.qnt", "ASSUMES.tsv"];
for (const args of [
  ["bash", join(TOOLS, "check_spec_pins.sh"), SPEC, "PINS.sha256", ...PINNED],
  ["python3", join(TOOLS, "check_assumes.py"), SPEC, "PINS.sha256", "ASSUMES.tsv"],
]) {
  const q = Bun.spawnSync(args, { env: process.env, cwd: SPEC });
  const text = (q.stdout.toString() + q.stderr.toString()).trim();
  console.log(`pre-check: ${args.join(" ")}\n${text}\nexit ${q.exitCode}`);
  if (q.exitCode !== 0) {
    console.log(`CONFORMANCE red: 0 traces, seed ${SEED}, 0 steps`);
    process.exit(1);
  }
}

const HOLDING = ["inv_C1", "inv_C2", "inv_C3", "inv_C4", "inv_C5", "inv_C6", "inv_C7", "inv_C7c", "inv_C8", "inv_Obs"];
const phases = [
  { name: "pinned", spec: "rap_min.qnt", main: "rap_min", step: "step", dir: "traces/pinned", tasks: [1], n: N, steps: MAX_STEPS },
  { name: "guided", spec: "guided.qnt", main: "guided", step: "guidedStep", dir: "traces/guided", tasks: [1], n: N, steps: MAX_STEPS },
  { name: "exhaust", spec: "guided.qnt", main: "guided", step: "exhaustStep", dir: "traces/exhaust", tasks: [1], n: N, steps: MAX_STEPS },
  { name: "twotask", spec: "twotask.qnt", main: "twotask", step: "twoTaskStep", dir: "traces/twotask", tasks: [1, 2], n: 50, steps: 12 },
  {
    name: "clockback",
    spec: "clockback.qnt",
    main: "clockback",
    step: "clockBackStep",
    dir: "traces/clockback",
    tasks: [1],
    n: 20,
    steps: 8,
  },
  { name: "foreign", spec: "foreign.qnt", main: "foreign", step: "foreignStep", dir: "traces/foreign", tasks: [1], n: 20, steps: 12 },
];
const traceFiles: string[] = [];
for (const p of phases) {
  const dir = join(UNIT, p.dir);
  TASKS.splice(0, TASKS.length, ...p.tasks);
  mkdirSync(dir, { recursive: true });
  // quint-connect replays every *.itf.json in its trace directory: start from an empty one
  for (const f of readdirSync(dir)) if (f.endsWith(".itf.json")) rmSync(join(dir, f));
  console.log(
    `phase ${p.name}: spec/${p.spec} --main ${p.main} --step ${p.step}, backend typescript, n-traces ${p.n}, max-samples ${p.n}, max-steps ${p.steps}, seed ${SEED}, invariants ${HOLDING.join(" ")}`,
  );
  const before = counters.traces;
  try {
    const result = await run({
      spec: join(SPEC, p.spec),
      main: p.main,
      step: p.step,
      backend: "typescript",
      nTraces: p.n,
      maxSamples: p.n,
      maxSteps: p.steps,
      seed: SEED,
      invariants: HOLDING,
      traceDir: dir,
      driver,
      stateCheck: makeCheck(`${p.main}::props::`),
    });
    replayed += result.tracesReplayed;
    console.log(`phase ${p.name}: ${result.tracesReplayed} traces replayed, state equal after every step`);
    if (result.tracesReplayed <= 1) {
      green = false;
      console.log(`phase ${p.name}: one trace checks one path`);
    }
  } catch (e) {
    green = false;
    replayed += Math.max(0, counters.traces - before - 1);
    if (e instanceof StateMismatchError) {
      console.log(`FIRST DIVERGENCE (phase ${p.name}): trace index ${e.traceIndex} in name-sorted order of ${dir}, step ${e.stepIndex}`);
    } else if (e instanceof TraceReplayError) {
      console.log(`REPLAY ERROR (phase ${p.name}): trace index ${e.traceIndex}, step ${e.stepIndex}, action ${e.action}: ${e.message}`);
      console.log(String(e.cause));
    } else {
      console.log(`ERROR (phase ${p.name}): ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
    }
  } finally {
    await closeCurrent();
  }
  for (const f of readdirSync(dir)) if (f.endsWith(".itf.json")) traceFiles.push(join(dir, f));
}

const table = (m: Map<string, number>) =>
  [...m.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, n]) => `${String(n).padStart(7)}  ${k}`)
    .join("\n");
console.log(`actions dispatched (all phases):\n${table(counters.actions)}`);
console.log(`model outcomes checked against the code, kind/outcome (all phases):\n${table(counters.modelOutcomes)}`);
console.log(`reply checks and directed targets reached (all phases):\n${table(counters.reach)}`);
const REACH = [
  "claim replay",
  "renew keeps a later expiresAt",
  "ack ok:none",
  "ack ok:stored",
  "sweep failed a task",
  "renew lease_expired",
  "renew after clock back stays refused",
  "read sees a dead lease",
  "claim sees a dead lease",
  // R4-U01 (seq-free): a resent stored id skipped beside a new one; hello_ok.stored names a stored id
  "ingest skips a stored id",
  "hello_ok.stored names a stored id",
  // R4-U01 F1 fixed: a frame carrying an id stored under another session is refused bad_frame (phase foreign)
  "ingest refuses a foreign id (bad_frame)",
];
for (const k of REACH) {
  if (!counters.reach.get(k)) {
    green = false;
    console.log(`reply check or directed target never reached: ${k}`);
  }
}

// ---- trace coverage over every trace the phases wrote
const cov = Bun.spawnSync(["bash", join(TOOLS, "trace_coverage.sh"), join(UNIT, "ACTIONS.txt"), ...traceFiles], { env: process.env });
console.log(
  `trace coverage: trace_coverage.sh ACTIONS.txt <${traceFiles.length} traces>\n${(cov.stdout.toString() + cov.stderr.toString()).trim()}`,
);
if (cov.exitCode !== 0) green = false;

console.log(`code under test: ${PKG}`);
console.log(`elapsed ${((Date.now() - started) / 1000).toFixed(1)} s`);
console.log(`CONFORMANCE ${green ? "green" : "red"}: ${replayed} traces, seed ${SEED}, ${counters.steps} steps`);
process.exit(green ? 0 : 1);
