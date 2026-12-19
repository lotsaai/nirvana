#!/usr/bin/env bun
//MISE description="Run the verification regression (leases, outbox paths)"
//MISE dir="{{config_root}}"
/**
 * Regression of the verified, fixed baseline on the seq-free code (R8-U01): leases (u1), agent output -> outbox
 * (u2a), outbox -> control plane (u2b). Six checks per area, in order, each through its gate:
 *   1. pins       the package manifest (PINS.sha256), the area's design-spec pins and approved assumes, the code
 *                 model's pins and approved assumes
 *   2. drift      every anchor of the code model quote-checked against the code under test (check_anchors.py)
 *   3. proof      Veil proofs (quint verify --backend veil --proofs) where one exists, bounded checks naming instance
 *                 and bounds for every property not proved, witness runs per observation (non-vacuity)
 *   4. traces     the quint-connect driver replays fresh traces (fixed seeds) against the real code; its CONFORMANCE
 *                 line must equal the expected one exactly (TICKETS-qstack Q9), then trace coverage (ACTIONS.txt)
 *   5. hazards    hazards.py on each of the area's hazard lists and variants
 *   6. proof test (proved areas) the same Veil proof through the same gate against every variant that targets a
 *                 proved invariant (spec/PROOF-TEST.tsv), each in a staged copy with fresh pins: every run must not
 *                 be `VERDICT PASS` and the targeted invariant's lemma must be broken in its axiom audit
 * One summary line per check, then `REGRESSION green|red`. Exit 1 on red. A missing input, a timeout, an error or an
 * unexpected verdict is red. Full output of every check: verification/regression/.work/logs/.
 *
 * Usage: [S4_PACKAGES=<checkout>/packages] mise run test:regression [AREA...]
 *   S4_PACKAGES: the code under test (default: this repository's packages); the drift check reads its parent.
 *   AREA: u1, u2a, u2b (default: all three).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../../../verification/regression");
const TOOLS = join(ROOT, "tools");
const PKG = resolve(process.env.S4_PACKAGES ?? join(ROOT, "../../packages"));
const WORK = join(ROOT, ".work");
const LOGS = join(WORK, "logs");
rmSync(WORK, { recursive: true, force: true });
// generated output of earlier runs never counts: quint verify's _apalache-out, the drivers' traces and scratch (a
// driver that dies early would otherwise leave the trace coverage check an earlier run's traces)
for (const a of ["u1", "u2a", "u2b"])
  for (const d of [join("spec", "_apalache-out"), "traces", "tmp"]) rmSync(join(ROOT, a, d), { recursive: true, force: true });
mkdirSync(LOGS, { recursive: true });
const env = { ...process.env, S4_PACKAGES: PKG, TMPDIR: WORK, JVM_ARGS: "-Xmx4g", PYTHONDONTWRITEBYTECODE: "1" };
// quint verify runs only on this Apalache/TLC server endpoint (project rule); the JVM heap stays below 6 GB
const SERVER = "--server-endpoint=localhost:8930";
const TLC = `--tlc-config=${join(TOOLS, "tlc.json")}`;

type Check = {
  area: string;
  name: string;
  cmd: string[];
  cwd: string;
  timeout: number; // seconds, outer limit; the gates have their own
  env?: Record<string, string>;
  pass: (out: string, code: number) => string | null; // the summary on success, null on failure
};

const lastLine = (out: string) => out.trimEnd().split("\n").at(-1) ?? "";
const gate = (expect: "PASS" | "OBSERVED") => (out: string, code: number) =>
  code === 0 && lastLine(out) === `VERDICT ${expect}` ? `VERDICT ${expect}` : null;
const py = (script: string, ...a: string[]) => ["python3", join(TOOLS, script), ...a];
const qgate = (spec: string, timeout: number, ...a: string[]) =>
  py(
    "quint_gate.py",
    "--root",
    spec,
    "--pins",
    "PINS.sha256",
    "--require",
    "model.qnt",
    "--require",
    "props.qnt",
    "--timeout",
    String(timeout),
    ...a,
  );

type Witnesses = { names: string[]; args: string[] };

function area(
  a: string,
  o: {
    approved: string;
    proofs: { invariants: string[] } | null;
    bounded: { label: string; args: string[]; timeout?: number }[];
    witnesses: Witnesses[];
    driver: { cmd: string[]; env?: Record<string, string>; expect: string; traces: string[] };
    hazards: string[][];
    hazardTimeout: number;
  },
): Check[] {
  const dir = join(ROOT, a);
  const spec = join(dir, "spec");
  const checks: Check[] = [];
  // 1. pins: package manifest (every file of the package), design spec + approved assumes, code model + its assumes
  checks.push({
    area: a,
    name: "pins",
    cwd: ROOT,
    timeout: 120,
    cmd: [
      "bash",
      "-c",
      [
        "set -e",
        "sha256sum --check --strict --quiet PINS.sha256",
        "echo 'package pins OK'",
        `cd ${a}/spec && files=$(cut -c67- PINS.sha256) && bash ../../tools/check_spec_pins.sh . PINS.sha256 $files`,
        `python3 ../../tools/check_assumes.py . PINS.sha256 ${o.approved}`,
        `cd ../code && files=$(cut -c67- PINS.sha256) && bash ../../tools/check_spec_pins.sh . PINS.sha256 $files`,
        "python3 ../../tools/check_assumes.py . PINS.sha256 ASSUMES.tsv",
      ].join("\n"),
    ],
    pass: (out, c) => {
      const ok = out.match(/^assumes OK \(\d+ approved\)$/gmu) ?? [];
      return c === 0 && out.includes("package pins OK") && ok.length === 2 ? `package, spec and code pins OK; ${ok.join(", ")}` : null;
    },
  });
  // 2. drift
  checks.push({
    area: a,
    name: "drift",
    cwd: ROOT,
    timeout: 120,
    cmd: py("check_anchors.py", "--source-root", dirname(PKG), "--anchors", join(dir, "anchors.tsv")),
    pass: (out, c) => (c === 0 && /^OK anchors: \d+ rows/u.test(lastLine(out)) ? `${lastLine(out)} (source ${dirname(PKG)})` : null),
  });
  // 3. proofs, bounded checks, witnesses
  const veil = (root: string, invariants: string[]) =>
    py(
      "quint_gate.py",
      "--root",
      root,
      "--pins",
      "PINS.sha256",
      "--require",
      "model.qnt",
      "--timeout",
      "1800",
      "verify",
      "props.qnt",
      "--backend",
      "veil",
      "--main",
      "props",
      "--invariants",
      ...invariants,
      "--proofs",
      "Proof.lean",
      SERVER,
    );
  if (o.proofs)
    checks.push({
      area: a,
      name: `proof ${o.proofs.invariants.join(" ")}`,
      cwd: ROOT,
      timeout: 1900,
      cmd: veil(spec, o.proofs.invariants),
      pass: (out, c) => {
        const missing = o.proofs?.invariants.filter((i) => !new RegExp(`^✓ ${i} is proved$`, "mu").test(out)) ?? [];
        return gate("PASS")(out, c) && missing.length === 0 ? `proved (Veil, Lean kernel): ${o.proofs?.invariants.join(" ")}` : null;
      },
    });
  for (const b of o.bounded)
    checks.push({
      area: a,
      name: `bounded ${b.label}`,
      cwd: ROOT,
      timeout: (b.timeout ?? 600) + 60,
      cmd: qgate(spec, b.timeout ?? 600, ...b.args),
      pass: (out, c) => (gate("PASS")(out, c) ? `checked: ${b.args.join(" ")}` : null),
    });
  for (const g of o.witnesses)
    checks.push({
      area: a,
      name: `witnesses (${g.names.length})`,
      cwd: ROOT,
      timeout: 900 * g.names.length + 60,
      cmd: [
        "bash",
        "-c",
        g.names
          .map(
            (w) =>
              `${qgate(spec, 900, ...g.args.map((x) => x.replace("{w}", w)))
                .map((x) => `'${x}'`)
                .join(" ")} || echo "WITNESS FAILED ${w}"`,
          )
          .join("\n"),
      ],
      pass: (out, c) => {
        const seen = (out.match(/^VERDICT OBSERVED$/gmu) ?? []).length;
        return c === 0 && seen === g.names.length && !out.includes("WITNESS FAILED")
          ? `${seen}/${g.names.length} OBSERVED: ${g.args.join(" ").replace("{w}", "*")}`
          : null;
      },
    });
  // 4. trace regression: exact CONFORMANCE line, then trace coverage over every trace of the run
  checks.push({
    area: a,
    name: "traces",
    cwd: dirname(dirname(ROOT)),
    timeout: 1800,
    cmd: o.driver.cmd,
    ...(o.driver.env ? { env: o.driver.env } : {}),
    pass: (out, c) => (c === 0 && lastLine(out) === o.driver.expect ? lastLine(out) : null),
  });
  checks.push({
    area: a,
    name: "trace coverage",
    cwd: dir,
    timeout: 600,
    cmd: [
      "bash",
      "-c",
      `shopt -s nullglob; t=(${o.driver.traces.join(" ")}); echo "\${#t[@]} traces"; bash ../tools/trace_coverage.sh ACTIONS.txt "\${t[@]}"`,
    ],
    pass: (out, c) => (c === 0 && /^trace coverage OK \(\d+ traces\)$/u.test(lastLine(out)) ? lastLine(out) : null),
  });
  // 5. hazards (one run per hazard list)
  for (const h of o.hazards)
    checks.push({
      area: a,
      name: `hazards ${h[2]}`,
      cwd: ROOT,
      timeout: 3600,
      cmd: py("hazards.py", "--root", spec, "--pins", "PINS.sha256", "--timeout", String(o.hazardTimeout), ...h),
      pass: (out, c) => (c === 0 && /^hazards OK \(\d+ variants\)$/u.test(lastLine(out)) ? `${lastLine(out)}: ${h.join(" ")}` : null),
    });
  // 6. proof test: the proof must break on every variant that targets a proved invariant (rows of spec/PROOF-TEST.tsv:
  // variant, targeted invariant, that invariant's lemma). Each variant is staged as model.qnt beside the pinned
  // props.qnt and Proof.lean, with fresh pins, under .work/pt.
  if (o.proofs) {
    const invariants = o.proofs.invariants;
    const rows = readFileSync(join(spec, "PROOF-TEST.tsv"), "utf8")
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l): [string, string, string] => {
        const [v = "", inv = "", lemma = ""] = l.split("\t");
        return [v, inv, lemma];
      });
    const stage = (v: string) => join(WORK, "pt", a, v);
    checks.push({
      area: a,
      name: `proof test (${rows.length} variants)`,
      cwd: ROOT,
      timeout: 1900 * rows.length,
      cmd: [
        "bash",
        "-c",
        rows
          .map(([v]) =>
            [
              `mkdir -p '${stage(v)}'`,
              `cp '${join(spec, "variants", `${v}.qnt`)}' '${join(stage(v), "model.qnt")}'`,
              `cp '${join(spec, "props.qnt")}' '${join(spec, "Proof.lean")}' '${stage(v)}/'`,
              `(cd '${stage(v)}' && sha256sum model.qnt props.qnt Proof.lean > PINS.sha256)`,
              `echo '=== PT ${v}'`,
              veil(stage(v), invariants)
                .map((x) => `'${x}'`)
                .join(" "),
            ].join("\n"),
          )
          .join("\n"),
      ],
      pass: (out) => {
        const parts = out.split(/^=== PT /mu).slice(1);
        // a lemma is broken when its `#print axioms` audit (the actual `info:` line, not the expected `- info:` of a
        // #guard_msgs diff) lists sorryAx or any axiom besides propext, Classical.choice, Quot.sound (an elaboration
        // failure leaves the lemma as its own axiom, which #guard_msgs reports)
        const broken = (p: string, lemma: string) =>
          [...p.matchAll(new RegExp(`^(?!- ).*'props\\.${lemma}' depends on axioms: \\[([^\\]]*)\\]`, "gmu"))].some((m) =>
            (m[1] ?? "").split(", ").some((x) => !["propext", "Classical.choice", "Quot.sound"].includes(x)),
          );
        const bad = rows.filter(([v, , lemma], i) => {
          const p = parts[i] ?? "";
          const verdicts = p.match(/^VERDICT \S+$/gmu) ?? [];
          return !p.startsWith(`${v}\n`) || verdicts.length === 0 || verdicts.includes("VERDICT PASS") || !broken(p, lemma);
        });
        return parts.length === rows.length && bad.length === 0
          ? `${rows.length}/${rows.length} variants break the proof at their invariant's lemma: ${rows.map(([v, i, l]) => `${v} ${i} ${l}`).join(", ")}`
          : null;
      },
    });
  }
  return checks;
}

// R2-U04 RUNS.tsv: every witness of instance_min (sampled); w_C5_foreignIdRefused only through instance_min_guide
const u1Witnesses = [
  "w_C1_twoLeasesOneTask",
  "w_C2_renewExtends",
  "w_C2_staleFrameRefused",
  "w_C3_resultAfterEvents",
  "w_C4_abortedPayloadSettles",
  "w_C5_resendSkipsStored",
  "w_C6_expiredCountsQueued",
  "w_C7_takeoverUnswept",
  "w_C7_holderReclaims",
  "w_C8_failedBeforeCheck",
  "w_C8_clockBackStaysFailed",
  "w_C7c_expiredReplyRecords",
  "w_C7_shownStaysEnded",
  "w_C8_unobservedExpiryUndone",
  "e_sweepRecords",
  "e_expiredUnsweptRenewRefused",
  "e_replayAfterRelease",
  "e_cancelAbortsRunning",
  "e_cancelFailedRefused",
];
const U1_HIDE = ["--hide", "prevTasks", "prevLeases", "prevSessions", "prevEvents"];
const u1Min = (inv: string) => ({
  label: `${inv} instance_min`,
  args: ["run", "instance_min.qnt", `--invariant=${inv}`, "--max-steps=30", "--max-samples=50000", "--seed=1", ...U1_HIDE],
  timeout: 900,
});
const tlc = (instance: string, ...props: string[]) => ["verify", "--backend", "tlc", TLC, SERVER, instance, ...props];
const AREAS: Record<string, () => Check[]> = {
  u1: () =>
    area("u1", {
      approved: "APPROVED.tsv",
      proofs: { invariants: ["inv_C1", "inv_C2", "inv_C3", "inv_C4", "inv_C5", "inv_C7c", "inv_C6"] },
      // R2-U04 RUNS.tsv P-min-* for the properties not proved; att3 kept from the earlier package
      bounded: [
        u1Min("inv_C7"),
        u1Min("inv_C8"),
        u1Min("inv_Obs"),
        {
          label: "inv_C7 inv_C8 instance_att3",
          args: ["run", "instance_att3.qnt", "--invariants", "inv_C7", "inv_C8", "--max-steps=30", "--max-samples=10000", "--seed=1"],
        },
      ],
      witnesses: [
        {
          names: u1Witnesses,
          args: ["run", "instance_min.qnt", "--observation={w}", "--max-steps=30", "--max-samples=50000", "--seed=1", ...U1_HIDE],
        },
        {
          names: ["w_C5_foreignIdRefused"],
          args: [
            "run",
            "instance_min_guide.qnt",
            "--step=guideStep",
            "--observation={w}",
            "--max-steps=30",
            "--max-samples=50000",
            "--seed=1",
            ...U1_HIDE,
          ],
        },
      ],
      driver: {
        // R4-U01's accepted run, same seed and sizes (S4-U09's phases plus the foreign phase)
        cmd: ["bun", join(ROOT, "u1/driver/run.ts"), "1000", "0x5409", "30"],
        expect: "CONFORMANCE green: 3090 traces, seed 0x5409, 94090 steps",
        traces: ["traces/*/*.itf.json"],
      },
      hazards: [
        ["--spec", "instance_min.qnt", "hazards.tsv", "--max-steps=30", "--max-samples=50000", "--seed=1"],
        ["--spec", "instance_min_guide.qnt", "hazards_guide.tsv", "--step=guideStep", "--max-steps=30", "--max-samples=50000", "--seed=1"],
        // package-side: the cancel-at-max step (owner ruling 2026-12-17T21:33Z Q-D) through S8-U02's directed run
        ["--spec", "guided_cancel.qnt", "hazards_directed.tsv", "--step=gstep", "--max-steps=30", "--max-samples=100000", "--seed=1"],
      ],
      hazardTimeout: 900,
    }),
  u2a: () =>
    area("u2a", {
      approved: "APPROVED.tsv",
      proofs: null,
      // R2-U02 RUNS.tsv
      bounded: [
        {
          label: "C9 C10 instance (sampled)",
          args: [
            "run",
            "instance.qnt",
            "--invariants",
            "C9EveryLineOnce",
            "C10NothingAfterResult",
            "--max-steps=30",
            "--max-samples=20000",
            "--seed=1",
          ],
          timeout: 1800,
        },
        {
          label: "C9 C10 instance (TLC, exhaustive)",
          args: tlc("instance.qnt", "--invariants", "C9EveryLineOnce", "C10NothingAfterResult"),
          timeout: 1800,
        },
        { label: "C11 instance (TLC, liveness)", args: tlc("instance.qnt", "--temporal=C11EventuallyEnqueued"), timeout: 1800 },
        {
          label: "C9 C10 instanceDeep (TLC, exhaustive)",
          args: tlc("instanceDeep.qnt", "--invariants", "C9EveryLineOnce", "C10NothingAfterResult"),
          timeout: 1800,
        },
        { label: "C11 instanceDeep (TLC, liveness)", args: tlc("instanceDeep.qnt", "--temporal=C11EventuallyEnqueued"), timeout: 1800 },
        {
          label: "C9 C10 instanceRealChild (TLC, exhaustive)",
          args: tlc("instanceRealChild.qnt", "--invariants", "C9EveryLineOnce", "C10NothingAfterResult"),
          timeout: 1800,
        },
        {
          label: "C9 C10 instanceNext (sampled)",
          args: [
            "run",
            "instanceNext.qnt",
            "--invariants",
            "C9EveryLineOnce",
            "C10NothingAfterResult",
            "--max-steps=40",
            "--max-samples=20000",
            "--seed=1",
          ],
          timeout: 1800,
        },
      ],
      witnesses: [
        {
          names: [
            "wCrashMidDrain",
            "wAppendDuringRead",
            "wInvalidLine",
            "wEmptyLineSkipped",
            "wPartialWaits",
            "wResultAfterLines",
            "wPendingAtCrashEnqueued",
            "wConfirmedPendingEnqueued",
          ],
          args: ["run", "instance.qnt", "--observation={w}", "--max-steps=25", "--max-samples=20000", "--seed=1"],
        },
      ],
      driver: {
        // R4-U02's accepted run, same seed and sizes
        cmd: [
          "bun",
          join(ROOT, "u2a/driver/run.ts"),
          "--traces",
          "60",
          "--campaign-traces",
          "60",
          "--seed",
          "20261218",
          "--max-steps",
          "30",
        ],
        expect: "CONFORMANCE green: 120 traces, seed 20261218, 3720 steps",
        traces: ["traces/*.itf.json", "traces/campaign/*.itf.json"],
      },
      hazards: [["--spec", "instance.qnt", "hazards.tsv", "--max-steps=25", "--max-samples=20000", "--seed=1"]],
      hazardTimeout: 600,
    }),
  u2b: () =>
    area("u2b", {
      approved: "APPROVED.tsv",
      proofs: { invariants: ["C12_StoredPrefix", "C13_DeleteOnlyStored"] },
      // R2-U03 RUNS.tsv (instanceLive2 timed out there: not run, not a pass)
      bounded: [
        {
          label: "C12 C13 C14 C17 instance1 (Veil, every reachable state)",
          args: [
            "verify",
            "instance1.qnt",
            "--backend",
            "veil",
            "--invariants",
            "C12_StoredPrefix",
            "C13_DeleteOnlyStored",
            "C14_ClosedAfterResult",
            "C17_CancelStops",
            SERVER,
          ],
          timeout: 1500,
        },
        {
          label: "C12 C13 C14 C17 instance2 (sampled)",
          args: [
            "run",
            "instance2.qnt",
            "--invariants",
            "C12_StoredPrefix",
            "C13_DeleteOnlyStored",
            "C14_ClosedAfterResult",
            "C17_CancelStops",
            "--max-steps",
            "50",
            "--max-samples",
            "20000",
            "--seed",
            "11",
          ],
          timeout: 1500,
        },
        {
          label: "C15 instanceLive (Veil, every reachable product state)",
          args: ["verify", "instanceLive.qnt", "--backend", "veil", "--no-invariant", "--temporal", "C15_Progress", SERVER],
          timeout: 1500,
        },
      ],
      witnesses: [
        {
          names: [
            "W_C12_StoredAfterReconnect",
            "W_ResendAfterLostAck",
            "W_TwoBatchesInFlight",
            "W_C13_DeletedAfterStored",
            "W_C13_InterruptDropsUnstored",
            "W_SettledInterrupted",
            "W_C14_Closed",
            "W_C15_AllAcked",
            "W_C17_CancelSettled",
            "W_C17_CancelAwaitConfirm",
            "W_C17_CancelRunning",
          ],
          args: [
            "run",
            "instance1.qnt",
            "--observation={w}",
            "--max-steps",
            "40",
            "--max-samples",
            "50000",
            "--seed",
            "7",
            "--verbosity",
            "1",
          ],
        },
      ],
      driver: {
        // R4-U03's driver with the regression's reduced campaign counts (each directed target still reached)
        cmd: ["bun", join(ROOT, "u2b/driver/run.ts")],
        env: {
          S4_SEED: "20261218",
          S4_STEPS: "60",
          S4_TRACES: "30",
          S4_CAMPAIGN_TRACES: "3",
          S4_CAMPAIGN_COUNTS: "expired=12,blocked=10,helloRace=5",
        },
        expect: "CONFORMANCE green: 78 traces, seed 20261218, 4758 steps",
        traces: ["traces/*.itf.json"],
      },
      hazards: [
        ["--spec", "instance1.qnt", "hazards.tsv", "--max-steps", "40", "--max-samples", "50000", "--seed", "7", "--verbosity", "1"],
      ],
      hazardTimeout: 900,
    }),
};

async function exec(c: Check): Promise<{ out: string; code: number; secs: number }> {
  const t0 = Date.now();
  // setsid: the check runs in its own process group, killed whole on the outer timeout
  const p = Bun.spawn(["setsid", ...c.cmd], { cwd: c.cwd, env: { ...env, ...c.env }, stdout: "pipe", stderr: "pipe" });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      process.kill(-p.pid, "SIGKILL");
    } catch {
      p.kill("SIGKILL");
    }
  }, c.timeout * 1000);
  const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  const out = o + e + (timedOut ? `\nTIMEOUT after ${c.timeout} s\n` : "");
  return { out, code: timedOut ? 124 : code, secs: (Date.now() - t0) / 1000 };
}

const chosen = process.argv.slice(2);
for (const a of chosen) if (!(a in AREAS)) throw new Error(`unknown area ${a}; one of ${Object.keys(AREAS).join(" ")}`);
const started = Date.now();
console.log(`code under test: ${PKG}`);
let green = true;
let n = 0;
for (const a of chosen.length ? chosen : Object.keys(AREAS)) {
  for (const c of AREAS[a]()) {
    n++;
    const log = join(LOGS, `${String(n).padStart(2, "0")}-${a}-${c.name.split(" ")[0]}.log`);
    let r: { out: string; code: number; secs: number };
    try {
      r = await exec(c);
    } catch (e) {
      r = { out: `ERROR ${String(e)}`, code: 1, secs: 0 };
    }
    writeFileSync(log, `$ (cd ${c.cwd} && ${c.cmd.join(" ")})\n${r.out}\nexit ${r.code}\n`);
    const ok = c.pass(r.out, r.code);
    if (!ok) green = false;
    console.log(
      `${a} ${c.name}: ${ok ? `PASS ${ok}` : `FAIL exit ${r.code}, last line: ${lastLine(r.out)}`} [${r.secs.toFixed(0)} s] ${ok ? "" : log}`.trimEnd(),
    );
  }
}
const secs = (Date.now() - started) / 1000;
console.log(
  `REGRESSION ${green ? "green" : "red"}: ${n} checks, ${secs.toFixed(0)} s${existsSync(LOGS) ? `, logs ${LOGS} (${readdirSync(LOGS).length})` : ""}`,
);
process.exit(green ? 0 : 1);
