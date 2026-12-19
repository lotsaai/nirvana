// R4-U03: the seq-free code. The compared pump state is its `sent` id set (room exhausted at MAX_INFLIGHT ids), the
// cursor comparison is gone (control.db has none), and the enqueues carry the model's id pick.
// S4-U08 u2b: S4-U07's runner for the fixed model (session_open modelled, F01). Added (marked S4-U08): the
// session_open actions in the schema, the comparison of cp.sessOpen (control.db's session row) and sessions.opened
// (in w.sess), the campaigns openError, openLost and openRefused, and three directed targets: a session_open asked
// again after an internal reply (F01), a refused session_open, a session_open request timer.
// S4-U07 runner: checks the spec pins and assumes, generates traces of this unit's revised model (spec/model.qnt)
// with quint-connect, names their anonymous steps (relabel.ts, S4-U03 T5), replays each through the quint-connect
// driver against the real code (harness.ts) and compares the state after every step.
// Campaigns, all part of the run: the model's own `step` on instance1 (random walk), and the directed steps of
// spec/campaign.qnt (S5-U03 R1), each a sub-relation of `step`. The run is red on a divergence, a failed pre-check,
// fewer than 50 agreeing traces, or a directed target no agreeing trace reaches (W_ResendAfterLostAck,
// O_blockedOnReady, a renew and a nack of an expired lease, a reconnect after the session closed, a send that throws,
// an ingest error). The count of each is printed on the line before the last.
// Usage: [S4_PACKAGES=<checkout>/packages] [S4_SEED=..] [S4_TRACES=..] [S4_CAMPAIGN_TRACES=..] [S4_STEPS=..]
//        [S4_SCRATCH=<dir>] [S4_TRACE_DIR=<dir>] [S4_STOP_AT_FIRST=1] bun driver/run.ts
// Defaults: 400 random traces and 40 per directed campaign, 60 steps, seed 20261218, traces in ../traces.
// Last line: CONFORMANCE <green|red>: <N> traces, seed <S>, <M> steps
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Effect, Layer, Schema } from "../../../../node_modules/.bun/effect@4.2.1/node_modules/effect/dist/index.js";
import {
  defineDriver,
  generateTraces,
  ITFBigInt,
  quintRunWithTraceGeneration,
  stateCheck,
  TraceGeneration,
  type ItfTrace,
} from "@firfi/quint-connect/effect";
import { relabel, type Itf } from "./relabel.ts";
import { codeReach, Harness, modelState, PKG, type ModelState, type View } from "./harness.ts";
import type { Json } from "../../../../packages/protocol/src/json.ts";

const UNIT = join(import.meta.dir, "..");
const SPEC = join(UNIT, "code");
const TOOLS = join(import.meta.dir, "../../tools");
process.env.TMPDIR = join(UNIT, "tmp");
mkdirSync(process.env.TMPDIR, { recursive: true });
const SEED = process.env.S4_SEED ?? "20261218";
const N_TRACES = Number(process.env.S4_TRACES ?? "400");
const N_CAMPAIGN = Number(process.env.S4_CAMPAIGN_TRACES ?? "40");
const MAX_STEPS = Number(process.env.S4_STEPS ?? "60");
const TRACES = process.env.S4_TRACE_DIR ?? join(UNIT, "traces");
const SCRATCH = process.env.S4_SCRATCH ?? join(UNIT, "tmp", "run");

const done = (green: boolean, traces: number, steps: number): never => {
  console.log(`CONFORMANCE ${green ? "green" : "red"}: ${traces} traces, seed ${SEED}, ${steps} steps`);
  process.exit(green ? 0 : 1);
};

// ---- the spec the traces come from must be the staged one, with no unapproved assume
for (const cmd of [
  ["bash", join(TOOLS, "check_spec_pins.sh"), SPEC, "PINS.sha256", "model.qnt", "props.qnt", "instance1.qnt", "campaign.qnt"],
  ["python3", join(TOOLS, "check_assumes.py"), SPEC, "PINS.sha256", "ASSUMES.tsv"],
]) {
  const r = Bun.spawnSync(cmd, { cwd: TOOLS, stdout: "pipe", stderr: "pipe" });
  console.log(`$ ${cmd.join(" ")}\n${r.stdout.toString()}${r.stderr.toString()}`.trimEnd());
  if (r.exitCode !== 0) {
    console.log(`pre-check failed (exit ${r.exitCode}): the run is invalid`);
    done(false, 0, 0);
  }
}
console.log(`code under test: ${PKG}`);

// ---- the model's compared state, read from the ITF state into the View shape
type Spec = {
  w: View["w"];
  d: { up: boolean; conn: View["d"]["conn"]; pumps: [number, { sent: number[] }][]; blocked: number[] };
  net: View["net"];
  cp: View["cp"];
  g: { connections: number };
};
type J = Json;
const isObj = (v: J): v is { [k: string]: J } => typeof v === "object" && v !== null && !Array.isArray(v);
const ord = (o: J): J =>
  isObj(o)
    ? Object.fromEntries(
        Object.keys(o)
          .sort()
          .map((k) => [k, ord(o[k] as J)]),
      )
    : Array.isArray(o)
      ? o.map(ord)
      : o;
const canon = (v: J) => JSON.stringify(ord(v));

function specOf(raw: J, prefix: string): Spec {
  if (!isObj(raw)) throw new Error("state is not an object");
  const m = modelState(raw, prefix);
  return {
    w: m.w,
    d: { up: m.d.up, conn: m.d.conn, pumps: m.d.pumps, blocked: m.d.blocked },
    net: { toCp: m.net.toCp, toW: m.net.toW, helloSess: m.net.helloSess, cpReady: m.net.cpReady },
    cp: m.cp,
    g: { connections: m.g.connections },
  };
}

/** Field-by-field comparison; returns the differing fields (empty when the states agree). */
function diff(spec: Spec, impl: View): string[] {
  const out: string[] = [];
  const cmp = (name: string, a: J, b: J) => {
    if (canon(a) !== canon(b)) out.push(`${name}: model ${canon(a)} code ${canon(b)}`);
  };
  cmp("w.sess", spec.w.sess, impl.w.sess);
  cmp("w.outbox", spec.w.outbox, impl.w.outbox);
  cmp("d.up", spec.d.up, impl.d.up);
  cmp("d.conn", spec.d.conn, impl.d.conn);
  if (impl.d.pumps !== "?") {
    const s = spec.d.pumps.filter(([k]) => impl.d.pumps !== "?" && impl.d.pumps.some(([j]) => j === k));
    cmp("d.pumps", s, impl.d.pumps);
  }
  if (impl.d.blocked !== "?") cmp("d.blocked", spec.d.blocked, impl.d.blocked);
  if (impl.d.roomOrBlocked) {
    const p = spec.d.pumps.find(([k]) => k === 1)?.[1];
    const ok = spec.d.blocked.includes(1) || (p !== undefined && p.sent.length >= 2);
    if (!ok)
      out.push(
        `d.pumps/blocked: code holds the session back (blocked or no room), model ${canon({ pumps: spec.d.pumps, blocked: spec.d.blocked })}`,
      );
  }
  cmp("net.toCp", spec.net.toCp, impl.net.toCp);
  cmp("net.toW", spec.net.toW, impl.net.toW);
  cmp("net.helloSess", spec.net.helloSess, impl.net.helloSess);
  cmp("net.cpReady", spec.net.cpReady, impl.net.cpReady);
  cmp("cp.events", spec.cp.events, impl.cp.events);
  // S4-U08: a session nirvanad never opened has no control.db row: its status is not observed ("?")
  if (!impl.cp.status.some(([, v]) => v === "?")) cmp("cp.status", spec.cp.status, impl.cp.status);
  cmp("cp.sessOpen", spec.cp.sessOpen, impl.cp.sessOpen);
  cmp("cp.lease", spec.cp.lease, impl.cp.lease);
  cmp("g.connections", spec.g.connections, impl.g.connections);
  return out;
}

// ---- the driver: one handler per model action (as quint --mbt names them), no catch-all
const s = { s: ITFBigInt };
const SCHEMA = {
  init: {},
  idle: {},
  engine_enqueueAny: { s: ITFBigInt, id: ITFBigInt, pay: ITFBigInt },
  engine_enqueueResultAny: { s: ITFBigInt, id: ITFBigInt, pay: ITFBigInt },
  engine_syncAckAny: s,
  engine_syncCheckAny: s,
  engine_sendAny: { s: ITFBigInt, k: ITFBigInt },
  engine_pumpEndAny: s,
  engine_stallAny: { R: Schema.Unknown },
  engine_tick: {},
  engine_leaseSignalAny: s,
  engine_connect: {},
  engine_helloOk: {},
  engine_syncDone: {},
  engine_ack: {},
  engine_nack: {},
  engine_cancel: {},
  engine_dropUnready: {},
  engine_restart: {},
  engine_connectTimeout: {},
  engine_ignoreHelloOk: {},
  engine_ignoreError: {},
  cp_hello: {},
  cp_ingest: {},
  env_disconnect: {},
  env_crash: {},
  env_lose: {}, // R4-U03: a named step now (only a reply is lost: harness.ts takes toW)
  env_repeat: { dir: Schema.String },
  env_ingestError: {},
  env_sendThrowsAny: s,
  env_expire: s,
  env_revive: s,
  env_sweep: s,
  env_cancel: s,
  // S4-U08: session_open
  engine_openAny: s,
  cp_open: {},
  env_openError: {},
  engine_openRes: {},
  engine_openTimeoutAny: s,
};
type Picks = { s?: bigint; pay?: bigint; k?: bigint; dir?: string; R?: Json };

function makeDriver(h: Harness) {
  const handlers = Object.fromEntries(
    Object.keys(SCHEMA).map((a) => [a, (p: Picks) => Effect.tryPromise({ try: () => h.act(a, p), catch: (e) => e })]),
  );
  return defineDriver(
    SCHEMA,
    () =>
      ({
        ...handlers,
        getState: () => Effect.sync(() => h.view()),
      }) as never,
  );
}

// ---- the directed targets (S5-U03 R1), counted on the model states of agreeing traces
const TARGETS = [
  "W_ResendAfterLostAck",
  "O_blockedOnReady",
  "renew_lease_expired",
  "nack_lease_expired",
  "reconnect_after_closed",
  "send_throws",
  "ingest_error",
  // S4-U08: F01's retry (engine_openAny after an internal reply), a refused session_open, a session_open request timer
  "open_internal_retried",
  "open_refused",
  "open_timeout",
] as const;
type Target = (typeof TARGETS)[number];
function targetsOf(t: Itf, prefix: string): Set<Target> {
  const hit = new Set<Target>();
  const ms: ModelState[] = t.states.map((x) => modelState(x, prefix));
  let internalSeen = false;
  for (const [j, m] of ms.entries()) {
    if (m.g.resentAfterLostAck.some(([, b]) => b)) hit.add("W_ResendAfterLostAck");
    if (m.d.conn.phase === "ready" && m.d.blocked.length > 0) hit.add("O_blockedOnReady");
    if (j === 0) continue;
    const a = String((t.states[j] as Itf["states"][number])["mbt::actionTaken"]);
    const prev = ms[j - 1] as ModelState;
    if (a === "engine_leaseSignalAny" && prev.cp.lease.some(([, l]) => l === "expired")) hit.add("renew_lease_expired");
    if (a === "engine_nack" && prev.net.toW[0]?.reason === "lease_expired") hit.add("nack_lease_expired");
    if (a === "engine_connect" && prev.w.sess.some(([, w]) => w.state === "closed")) hit.add("reconnect_after_closed");
    if (a === "env_sendThrowsAny") hit.add("send_throws");
    if (a === "env_ingestError") hit.add("ingest_error");
    const r0 = prev.net.toW[0];
    const pending = r0?.tag === "openRes" && prev.d.opening.includes(r0.s);
    if (a === "engine_openRes" && pending && r0.reason === "internal") internalSeen = true;
    if (a === "engine_openAny" && internalSeen) hit.add("open_internal_retried");
    if (a === "engine_openRes" && pending && ["stale_lease", "lease_expired"].includes(r0.reason)) hit.add("open_refused");
    if (a === "engine_openTimeoutAny") hit.add("open_timeout");
  }
  return hit;
}

// the directed campaigns first: a mutant run with S4_STOP_AT_FIRST=1 then ends at its first divergence early.
// S8-U01: S4_CAMPAIGN_COUNTS=name=n,... overrides the trace count of single campaigns (random included); helloRace added.
const COUNTS = new Map(
  (process.env.S4_CAMPAIGN_COUNTS ?? "")
    .split(",")
    .filter((kv) => kv !== "")
    .map((kv) => [kv.split("=")[0], Number(kv.split("=")[1])] as const),
);
const CAMPAIGNS = [
  { name: "lostAck", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "lostAckStep", n: N_CAMPAIGN },
  { name: "expired", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "expiredStep", n: N_CAMPAIGN },
  { name: "closed", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "closedStep", n: N_CAMPAIGN },
  { name: "sendThrows", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "sendThrowsStep", n: N_CAMPAIGN },
  { name: "ingestError", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "ingestErrorStep", n: N_CAMPAIGN },
  { name: "blocked", spec: join(SPEC, "campaign.qnt"), main: "campaignLease3", step: "blockedStep", n: N_CAMPAIGN },
  { name: "openError", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "openErrorStep", n: N_CAMPAIGN },
  { name: "openLost", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "openLostStep", n: N_CAMPAIGN },
  { name: "openRefused", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "openRefusedStep", n: N_CAMPAIGN },
  { name: "helloRace", spec: join(SPEC, "campaign.qnt"), main: "campaign", step: "helloRaceStep", n: N_CAMPAIGN },
  { name: "random", spec: join(SPEC, "instance1.qnt"), main: "instance1", step: undefined, n: N_TRACES },
].map((c) => ({ ...c, n: COUNTS.get(c.name) ?? c.n }));
const STOP_AT_FIRST = process.env.S4_STOP_AT_FIRST === "1";

// ---- generate, name, replay
async function main() {
  rmSync(TRACES, { recursive: true, force: true });
  mkdirSync(TRACES, { recursive: true });
  rmSync(SCRATCH, { recursive: true, force: true });
  let green = 0;
  let total = 0;
  let steps = 0;
  const reds: string[] = [];
  /** Steps whose state the code matched, by action: what the conformance claim covers. */
  const agreed = new Map<string, number>();
  const reached = new Map<Target, number>(TARGETS.map((x) => [x, 0]));
  let stopped = false;
  for (const c of CAMPAIGNS) {
    const raw = join(TRACES, "raw", c.name);
    mkdirSync(raw, { recursive: true });
    const prefix = `${c.main}::props::`;
    const gen = await Effect.runPromise(
      generateTraces({
        spec: c.spec,
        main: c.main,
        ...(c.step ? { step: c.step } : {}),
        nTraces: c.n,
        maxSteps: MAX_STEPS,
        seed: SEED,
        backend: "typescript",
        traceDir: raw,
      }),
    );
    let named = 0;
    const traces: Itf[] = [];
    for (const [i, t] of gen.entries()) {
      const r = relabel(t as object as Itf, prefix);
      named += r.named;
      traces.push(r.trace);
      writeFileSync(join(TRACES, `${c.name}_${String(i).padStart(3, "0")}.itf.json`), JSON.stringify(r.trace));
    }
    console.log(
      `campaign ${c.name}: generated ${traces.length} traces (quint run --mbt, ${c.spec.split("/").at(-1)} --main ${c.main}${c.step ? ` --step ${c.step}` : ""}, --max-steps ${MAX_STEPS}, seed ${SEED}); ${named} anonymous steps named (env_lose/env_repeat)`,
    );
    for (const [i, t] of traces.entries()) {
      total++;
      const id = `${c.name}_${String(i).padStart(3, "0")}`;
      const h = new Harness(t, i, join(SCRATCH, c.name), prefix);
      const check = stateCheck(
        (rawState) => Effect.sync(() => specOf(rawState as Json, prefix)),
        (spec: Spec, impl: View) => {
          const d = diff(spec, impl);
          h.lastDiff = d.join("\n    ");
          return d.length === 0;
        },
      );
      const layer = Layer.succeed(TraceGeneration, { generate: () => Effect.succeed([t as object as ItfTrace]) });
      let verdict = "green";
      try {
        await Effect.runPromise(
          quintRunWithTraceGeneration({ spec: c.spec, seed: SEED, nTraces: 1, driverFactory: makeDriver(h), stateCheck: check }).pipe(
            Effect.provide(layer),
          ),
        );
        green++;
        steps += t.states.length;
        for (const x of t.states) {
          const a = String(x["mbt::actionTaken"]);
          agreed.set(a, (agreed.get(a) ?? 0) + 1);
        }
        for (const x of targetsOf(t, prefix)) reached.set(x, (reached.get(x) ?? 0) + 1);
      } catch (e) {
        const err = e as { _tag?: string; stepIndex?: number; message?: string; cause?: Error };
        const step = err.stepIndex ?? -1;
        steps += step + 1;
        for (const x of t.states.slice(0, Math.max(0, step))) {
          const a = String(x["mbt::actionTaken"]);
          agreed.set(a, (agreed.get(a) ?? 0) + 1);
        }
        const action = t.states[step]?.["mbt::actionTaken"];
        const why =
          err._tag === "StateMismatchError"
            ? h.lastDiff
            : `${err.message ?? String(e)}${err.cause ? ` (${String(err.cause.message ?? err.cause)})` : ""}`;
        verdict = `red at step ${step} (${String(action)}): ${err._tag ?? "error"}\n    ${why}`;
        reds.push(`${id} ${verdict}`);
      } finally {
        await h.dispose();
      }
      console.log(`${id} ${verdict}`);
      if (verdict !== "green") {
        const acts = t.states.map((x) => x["mbt::actionTaken"]).join(",");
        console.log(`    actions: ${acts}\n    code log: ${h.logs.slice(-12).join(" | ")}`);
        if (STOP_AT_FIRST) {
          console.log("S4_STOP_AT_FIRST: the run stops at its first divergence");
          stopped = true;
          break;
        }
      }
    }
    if (stopped) break;
  }
  rmSync(SCRATCH, { recursive: true, force: true });
  console.log(`summary: ${green} of ${total} traces agree at every step; ${reds.length} diverge`);
  for (const r of reds.slice(0, 20)) console.log(`DIVERGENCE ${r.split("\n")[0]}`);
  const all = readFileSync(join(UNIT, "ACTIONS.txt"), "utf8")
    .split("\n")
    .filter((a) => a !== "");
  console.log(`steps agreed by action: ${all.map((a) => `${a}=${agreed.get(a) ?? 0}`).join(" ")}`);
  console.log(`actions with no agreed step: ${all.filter((a) => !agreed.get(a)).join(" ") || "none"}`);
  console.log(
    `code-side counts: ${Object.entries(codeReach)
      .map(([k, n]) => `${k}=${n}`)
      .join(" ")}`,
  );
  const missing = TARGETS.filter((x) => !reached.get(x));
  for (const x of missing) console.log(`NOT REACHED: ${x}: no agreeing trace reaches this branch`);
  const ok = reds.length === 0 && green >= 50 && missing.length === 0;
  console.log(`directed targets reached (agreeing traces): ${TARGETS.map((x) => `${x}=${reached.get(x)}`).join(" ")}`);
  done(ok, total, steps);
}

await main();
