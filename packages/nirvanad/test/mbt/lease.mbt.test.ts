// Model-based test of the lease protocol: traces generated from verification/lease/LeaseMbt.qnt (Quint) are replayed
// against nirvanad's real claim, renew, cancel, sweep and ingestEvents, and the real tables are compared with the model
// after every step. See verification/lease/README.md. Run bigger with `mise run verify:lease:mbt`.
//   MBT_SEED     the seed of the trace generator (a decimal or 0x integer), default 1
//   MBT_TRACES   the number of traces, default 20
//   MBT_STEPS    the longest trace, default 40
import { fileURLToPath } from "node:url";
import { expect, test } from "bun:test";
import { run } from "@firfi/quint-connect";
import { coverage, describeStep, leaseDriver, leaseStateCheck, steps } from "./lease-driver.ts";

// quint is a pinned tool (mise.toml). Without it on PATH the test skips with a warning, as the git and jj suites do, and never
// reaches for an unpinned `npx`. `mise run verify:lease:mbt` sets MBT_REQUIRE_QUINT=1, which turns the skip into a failure.
const quint = Bun.which("quint");
const required = process.env.MBT_REQUIRE_QUINT === "1";
if (!quint && !required) console.warn("lease model-based test skipped: quint is not on PATH (run it with `mise run verify:lease:mbt`)");

const seed = process.env.MBT_SEED ?? "1";
const nTraces = Number(process.env.MBT_TRACES ?? "20");
const maxSteps = Number(process.env.MBT_STEPS ?? "40");

/** Steps and states a run of 100 traces or more must have exercised, or it is not testing what it claims. */
const REACHED = [
  "claimLease:ok",
  "claimAgain:replay",
  "claimAgain:expired",
  "claimRefused:refused",
  "openSessionStep:ok",
  "openSessionStep:replay",
  "openSessionStep:stale",
  "openSessionStep:expired",
  "renewStep:ok",
  "renewStep:stale",
  "renewStep:expired",
  "expireStep:ok",
  "sweepAll:ok",
  "sweep:requeued",
  "sweep:failed",
  "cancelStep:ok",
  "cancelStep:refused",
  "discardStep:ok",
  "deliverStep:accept",
  "deliverStep:replay",
  "deliverStep:nack:stale_lease",
  "deliverStep:nack:lease_expired",
  "deliver:write-after-result",
  "deliver:accept:write",
  "deliver:accept:result:completed",
  "deliver:accept:result:failed",
  "deliver:nack:write:stale_lease",
  "deliver:nack:write:lease_expired",
  "deliver:nack:result:stale_lease",
  "deliver:nack:result:lease_expired",
  "state:queued",
  "state:leased",
  "state:done",
  "state:failed",
  "state:cancelled",
  "state:leased:last-attempt",
];

test.skipIf(!quint && !required)(
  `the real lease code matches LeaseMbt.qnt (seed ${seed}, ${nTraces} traces of up to ${maxSteps} steps)`,
  async () => {
    if (!quint) throw new Error("quint is not on PATH, but MBT_REQUIRE_QUINT=1 asks for the model-based test to run");
    const started = performance.now();
    try {
      const result = await run({
        spec: fileURLToPath(new URL("../../../../verification/lease/LeaseMbt.qnt", import.meta.url)),
        quintBin: quint,
        main: "LeaseMbt",
        init: "mbtInit",
        step: "mbtStep",
        seed,
        nTraces,
        maxSamples: nTraces,
        maxSteps,
        driver: leaseDriver,
        stateCheck: leaseStateCheck,
      });
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      const lines = [...coverage].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `  ${k.padEnd(34)} ${n}`);
      console.log(`mbt: seed ${result.seed}, ${result.tracesReplayed} traces, ${steps.count} steps, ${seconds}s\n${lines.join("\n")}`);
      expect(result.tracesReplayed).toBe(nTraces);
    } catch (e) {
      console.error(`mbt FAILED: seed ${seed}, ${nTraces} traces, at step: ${describeStep()}`);
      throw e;
    }
    // a run too small to reach the interesting steps proves little: say so instead of passing quietly
    if (nTraces >= 100) {
      const missed = REACHED.filter((k) => !coverage.has(k));
      expect(missed, `the run never reached: ${missed.join(", ")}`).toEqual([]);
    }
  },
  600_000,
);
