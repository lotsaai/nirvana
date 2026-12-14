import { describe, expect, test } from "bun:test";
import { runClaimRace } from "./race.ts";

// M2 check: N concurrent claimers always get exactly one lease per task. The processes are real (separate
// connections, separate event loops) and call the real `claim`. Correctness comes from BEGIN IMMEDIATE, so the
// assertion cannot fail on timing; only the amount of contention varies. See immediate.test.ts for the
// deterministic lock check that pins what this race relies on.
test("8 processes x 100 rounds: exactly one winner per round, one lease row per task, zero errors", async () => {
  const r = await runClaimRace({ procs: 8, rounds: 100, stepMs: 8, mode: "immediate" });
  expect(r.crashes).toBe(0);
  expect(r.errors).toEqual({});
  expect(r.roundsNotExactlyOneWinner).toBe(0);
  expect(r.tasksWithLeaseRowsNot1).toBe(0);
  expect(r.winnerDisagreesWithLeaseRow).toBe(0);
  expect(r.workersThatWon).toBeGreaterThan(1); // real interleaving, not one process taking everything
}, 30_000);

// Soak: NIRVANA_SOAK=1. The deferred-transaction control must FAIL (it proves the harness can detect a bad
// transaction); the immediate soak must pass. Asserting errors in the default run would itself be flaky.
describe.skipIf(!process.env.NIRVANA_SOAK)("soak (NIRVANA_SOAK=1)", () => {
  test("negative control: deferred transactions lose rounds and hit SQLITE_BUSY", async () => {
    const r = await runClaimRace({ procs: 8, rounds: 200, stepMs: 15, mode: "deferred" });
    console.log("deferred control", JSON.stringify(r));
    // Whether a round is lost depends on CPU count; lock errors are the stable signal. Either one proves detection.
    const lockErrors = (r.errors.SQLITE_BUSY ?? 0) + (r.errors.SQLITE_BUSY_SNAPSHOT ?? 0);
    expect(lockErrors > 0 || r.roundsNotExactlyOneWinner > 0).toBe(true);
  }, 60_000);

  test("16 processes x 1000 rounds, immediate: zero failures", async () => {
    const r = await runClaimRace({ procs: 16, rounds: 1000, stepMs: 6, mode: "immediate" });
    console.log("immediate soak", JSON.stringify(r));
    expect(r.crashes).toBe(0);
    expect(r.errors).toEqual({});
    expect(r.roundsNotExactlyOneWinner).toBe(0);
    expect(r.tasksWithLeaseRowsNot1).toBe(0);
    expect(r.winnerDisagreesWithLeaseRow).toBe(0);
  }, 120_000);
});
