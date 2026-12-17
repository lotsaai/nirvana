---
name: verify-nirvana-core
description: "Check the lease protocol (u1, C1-C8), agent output -> outbox (u2a, C9-C11) and outbox -> control plane (u2b, C12-C17) of nirvanad and workspaced for changes to packages/nirvanad and packages/workspaced; run before and after those edits."
---

# verify-nirvana-core

One command, five checks per area, the fixed baseline only (no defect reproductions, no stock models). Run it on
every change to `packages/nirvanad`, `packages/workspaced`, `packages/db` or `packages/protocol`.

## Promise and scope

- **Approved properties** (owner-approved, frozen by the coordinator in `verification/core/spec`, copied here
  byte for byte; harm: a task run twice or lost, an event lost, duplicated or reordered, a cancel ignored):
  - u1 leases (`u1/spec/props.qnt`): C1 at most one unreleased lease per task; C2 only the holder of a live lease
    writes (renew, session_open, session_events); C3 nothing stored after a result; C4 a stored result settles session,
    lease and task; C5 stored events are the contiguous prefix; C6 a dead lease's task counts as queued/failed; C7 an
    expired lease ends (takeover, reported statuses; C7c: a `lease_expired` answer records the expiry); C8 at most
    MAX_ATTEMPTS attempts, a task shown failed stays failed.
  - u2a agent output -> outbox (`u2a/spec/props.qnt`): C9 every complete non-empty line becomes one item, in order;
    C10 nothing after the result; C11 every pending line is eventually enqueued (temporal, under engine fairness).
  - u2b outbox -> control plane (`u2b/spec/props.qnt`): C12 the control plane stores a prefix of the outbox; C13 only
    stored items are deleted (lease-loss exception); C14 closed only after the result is stored; C15 progress
    (temporal); C17 a cancel stops sending and interrupts.
- **Last aligned source revision**: `cd2e984` (cd2e984cc73e3bac37ab73fa33afdd16c0b226a7) plus the four approved fixes
  in the owner's working copy: RA' (expiry recorded on observation: `holder.ts`, `tasks.ts`, `sessions.ts`,
  `server.ts`), R1 (gated spawning row re-reads child.pid: `supervisor.ts:174-176`), F01 (session_open `internal` is
  asked again: `transport.ts:330, 342-347, 355`), F02 (close handler survives a busy control.db: `server.ts:530-535`;
  not modelled). Anchor label `@cd2e984+RA'+R1+F01+F02`.
- **Model action/variable => path:line@commit => atomicity**: the full tables are the anchor files, checked by the
  drift check on every run: `u1/anchors.tsv` (127 rows), `u2a/anchors.tsv` (116), `u2b/anchors.tsv` (179); columns
  state_field, site, kind, status (modeled / assumed_env / out_of_scope), model_action, reason, quoted_code. The
  protected sites of the four fixes:

  | Model action | Site | Atomicity |
  |---|---|---|
  | u1 `engine_renew`/`engine_openSession`/`engine_ingest` lease_expired records (RA' part R) | `packages/nirvanad/src/holder.ts:28-29` -> `expireLease` `holder.ts:39-47` | one IMMEDIATE transaction with the refusal |
  | u1 `engine_claim`, `engine_cancel`, `engine_read` record dead leases (RA') | `tasks.ts:98-104, 170-175`, `server.ts:111, 185, 392, 414, 451, 465` | in the request's transaction |
  | u1 `engine_sweep` | `tasks.ts:182-205` (`expireLease` per lease) | one transaction for all dead leases |
  | u2a `env_childPublish` of a gated row (R1) | `packages/workspaced/src/supervisor.ts:173, 176, 191` | one poll of the drive loop |
  | u2b `engine_openRes` internal -> asked again (F01) | `packages/workspaced/src/transport.ts:344-346, 348, 355` | one reply callback; `later` read in the finally |

- **Domains, assumptions, unobserved state, non-goals**: approved assumes only — u1 `maxSeqNonNeg`,
  `leaseIdsBelowBig`, `maxAttemptsPos` (`u1/spec/APPROVED.tsv`); u1 code model `maxSeqNonNeg`, `leaseIdsBelowBig`
  (`u1/code/ASSUMES.tsv`); u2a, u2b none. Unobserved by the drivers (compared through effects or not at all, see the
  S4 units' OBSERVED.tsv): u1 the read's session projection when the reply shows an older lease's session; u2a the
  daemon memory `gated`/`confirmed`; u2b `d.opening`, F02, the point between the opened update and the ack inside
  onHelloOk. Not covered: U3 session lifecycle and U4-U7, the real worker daemon process, real time (clocks are
  injected), the sweep timer (fired as a model step), network beyond one WebSocket per worker.

## Run

From the repository root:

```sh
bun verification/regression/run.ts            # all areas, about 23 min (1349 s measured)
bun verification/regression/run.ts u1         # one area: u1 | u2a | u2b
S4_PACKAGES=<checkout>/packages bun verification/regression/run.ts   # another copy of the code
```

Dependencies (measured on this run): quint 0.35.0 (rust simulator, TLC through `quint verify --backend tlc`, Veil
57447722 with Lean v4.35.0 in `~/.quint/veil`), bun 1.4.5, Python 3.14, OpenJDK 27 (TLC), the repository's
`node_modules` (`@firfi/quint-connect`, `effect`, `zod`). `quint verify` runs only on
`--server-endpoint=localhost:8930`; JVM heap 4 GB (`JVM_ARGS`, `tools/tlc.json`). No network. Scratch output goes to
`verification/regression/.work/` (logs) and `<area>/tmp`, `<area>/traces`, `<area>/spec/_apalache-out` (all
gitignored); `run.ts` deletes them at its start, so no check can read an earlier run's output. Traces are
regenerated from fixed seeds, never stored.

Expected output: one `PASS` line per check, then

```text
REGRESSION green: 27 checks, <seconds> s, logs .../verification/regression/.work/logs (27)
```

and exit 0. Any `FAIL` line names its log; the run then ends `REGRESSION red` with exit 1. Measured on the working
copy (2026-12-19): 1349 s for 26 checks; per area u1 314 s (traces 207 s), u2a 256 s (traces 191 s), u2b 779 s
(traces 652 s). Line counts and the comparison with the product code: `verification/core/units/S8-U01/SIZE.md`.

Every quint run goes through `tools/quint_gate.py` with its own timeout; `run.ts` adds an outer timeout and kills the
check's process group. Missing inputs, timeout, unknown, error, empty exploration and incomplete checks never pass:
each check passes only on exit 0 and its exact success line (`VERDICT PASS`/`OBSERVED`, `OK anchors`, the exact
`CONFORMANCE` line, `trace coverage OK`, `hazards OK`).

## Gates

The five checks, in order, per area (`run.ts` prints one line each):

1. **Pins** (`pins`): `sha256sum --check --strict PINS.sha256` over every file of the package (TICKETS-qstack Q4:
   the runner pin-checks what it generates from), `tools/check_spec_pins.sh` on every file of `<area>/spec/PINS.sha256`
   (model, properties, instances, hazard list, variants, approved assumes, proof) and `tools/check_assumes.py` with
   `APPROVED.tsv`; the same on the code model `<area>/code` with `ASSUMES.tsv`. Each driver also re-checks its code
   model's pins and assumes before it generates.
2. **Drift** (`drift`): `tools/check_anchors.py --source-root <parent of S4_PACKAGES> --anchors <area>/anchors.tsv`:
   every anchored line still holds its quoted code. It does not find new writers: inspect any new or moved write of
   covered state by hand (see Read and maintain).
3. **Proof or bounded check**:
   - proved (Veil, Lean kernel, `quint verify --backend veil --proofs`): u1 `inv_C1`-`inv_C6`, `inv_C7c`
     (`u1/spec/Proof.lean`); u2b `C12_StoredPrefix`, `C13_DeleteOnlyStored` (`u2b/spec/Proof.lean`). Design model only.
   - checked, bounded: u1 `inv_C7 inv_C8` on `instance_min` (TASKS {1}, WORKERS {1,2}, SESSION_IDS {1,2}, LEASE_IDS
     {1,2,3}, MAX_SEQ 3, TTL 2, MAX_TIME 4, MAX_ATTEMPTS 2; 30 steps, 20000 samples, seed 1) and `instance_att3`
     (MAX_ATTEMPTS 3; 30 steps, 10000 samples, seed 1); u2a `C9 C10` exhaustively and `C11` with liveness by TLC on
     `instance` (1 session, MAX_LINES 3, PER_TX 2, MAX_CRASHES 2, MAX_INTERRUPTS 1, empty lines); u2b `C14 C17` on
     `instance1` (1 session, MAX_SEQ 2, BATCH 2, MAX_INFLIGHT 2, CHAN_CAP 3, one disconnect, crash and loss, LEASE_EVENTS
     2; 40 steps, 20000 samples, seed 7) and `C15` by Veil's explicit-state checker over every reachable product state
     of `instanceLive` (as instance1 with PAYLOADS {0}, LEASE_EVENTS 1).
   - witnesses (non-vacuity): every observation of the properties, one `--observation` per run: u1 14 on
     `instance_min` (30 steps, 100000 samples, seed 1), u2a 8 on `instance` (25 steps, 20000 samples, seed 1), u2b 11
     on `instance1` (40 steps, 50000 samples, seed 7). Each must be `OBSERVED`.
4. **Trace regression** (`traces`, `trace coverage`): each area's quint-connect driver generates traces of its code
   model from fixed seeds and replays them against the code under test, comparing the state after every step. The
   last line must equal exactly (TICKETS-qstack Q9):
   - u1: `CONFORMANCE green: 3070 traces, seed 0x5409, 93830 steps` (S4-U09's accepted run: 1000 traces each of the
     pinned instance, guided, exhaust; twotask 50; clockback 20; every reply check and directed target reached);
   - u2a: `CONFORMANCE green: 120 traces, seed 20261218, 3720 steps` (S4-U08's accepted run: 60 pinned + 60 campaign;
     targets settleWithLinesPending, partialOnlyWindow, overlongLineConsumed, reservedTypeLineConsumed);
   - u2b: `CONFORMANCE green: 78 traces, seed 20261218, 4758 steps` (60 steps; campaigns lostAck, closed, sendThrows,
     ingestError, openError, openLost, openRefused 3 each, expired 12, blocked 10, helloRace 5, random 30; the ten
     directed targets of S4-U10 each reached; S4-U10 ran 760 traces, reduced here for time).
   Then `tools/trace_coverage.sh <area>/ACTIONS.txt` over every trace of the run: every model action occurs.
   The exact line fixes the trace and step counts, so a run that stops early or replays fewer traces is red.
5. **Hazard regression** (`hazards`): `tools/hazards.py` on `<area>/spec/hazards.tsv`: u1 16 variants on
   `instance_min` (30 steps, 20000 samples, seed 1), u2a 12 on `instance` (25 steps, 20000 samples, seed 1), u2b 13 on
   `instance1` (40 steps, 50000 samples, seed 7); u1 also `hazards_directed.tsv` (`v_C8_cancelExpiredAtMax`) on
   `guided_cancel.qnt --step=gstep` (task 1 only, 30 steps, 100000 samples, seed 1). Each weakened variant must
   violate its invariant, each over-restricted one must lose its witness.

u1's variants were rebuilt by this unit on the re-frozen model (sha256 d30f32d0...): each is the new `model.qnt` with
the same single change as the earlier variant (the earlier variants were one-line edits of S2-U12's model 1bfc4c21...),
under the same file name and hazard header. `v_C8_clockBackUnfails` is obsolete, commented out in
`u1/spec/hazards.tsv`: legal under the re-frozen C8 (S6-U04 PROPS-CHANGES row 9, witness
`w_C8_unobservedExpiryUndone`). `v_C8_cancelExpiredAtMax` applies again since C8 gained `inv_C8cancel` (S8-U03, owner
ruling 2026-12-17T21:33Z Q-D: a cancel whose own request reads the last attempt's lease ended is refused `failed`);
its broken step needs the directed run above.

Package-side changes against the S4 inputs (all pinned in `PINS.sha256`): import paths point at the repository's
`packages`; `u1/anchors.tsv` and `u2a/anchors.tsv` re-labelled to the working copy (`fixed/packages/` -> `packages/`,
one u1 row moved `server.ts:540` -> `:545` by F02's close handler, classified no effect); u2b `campaign.qnt` gains
`helloRaceStep` (trace generation only, a sub-relation of `step`: the frames around hello_ok, so that
`engine_dropUnready`, 1 of S4-U10's 760 traces, is covered) and `run.ts` takes `S4_CAMPAIGN_COUNTS`.

Counterexample triage replays on the actual code and separates property, model, instrumentation and code failures.

## Triage rules

A red check is a ticket that records code fault or design gap; the property owner decides it. Never re-pin, widen a
bound or edit a model to make a run green.

| Red check | Read first | Usual cause | Route |
|---|---|---|---|
| pins | the mismatching file | a package file changed | coordinator re-pins only after the owner's recorded approval |
| drift | the `ERROR` rows | an anchored line moved or changed | moved, same code: update the row's line (no effect) and re-pin; changed writer or new writer of covered state: model drift -> S3, then S4 |
| proof | quint's output above `VERDICT` | a toolchain change (Veil/Lean) or a pinned file changed | S7 |
| bounded / witnesses | the counterexample trace | a design defect, or a model too narrow (`NOT_OBSERVED`) | S2 / S6 |
| traces | `FIRST DIVERGENCE`, the compared fields, the action | the code changed behaviour (code fault), or the model no longer matches intended behaviour | replay the trace on the code; code fault -> S6 (fix in code); intentional change -> S2 promise ticket; model drift -> S3 + S4 |
| trace coverage | the action with count 0 | the code model or campaigns changed | S4 |
| hazards | the variant that passed | the model or properties changed under the hazard | S2 / S4 |
| any `TIMEOUT`, `ERROR`, `EMPTY` | the log | tool or resource fault | fix the cause and rerun; never counts as pass |

## Adequacy readout

Model hashes: u1 design `model.qnt` d30f32d0..., props a2df80f5... (S8-U03: + `inv_C8cancel`); u1 code e76d55bf...; u2a design e7520178...,
code ceb6e16c...; u2b design 55f65f3b..., code 672a5f56... (code `campaign.qnt` changed by this unit). Date
2026-12-19, aligned source cd2e984 + RA' + R1 + F01 + F02.

| Readout | Value |
|---|---|
| `TAR` (or `N/A`) and negative-mutant rejection rate | quint_connect replay, model traces consumed by the code: u1 3070/3070, u2a 120/120, u2b 78/78 traces agree at every step (CPU replay of real code). Negative mutants: u1 25/25 code mutants red at exactly this run's sizes (S4-U09 MUTANTS.tsv; M01 not applicable after RA', M22 equivalent); this unit's breaks 3/3 red (below). No paired tampered-trace mutants were run. |
| Clean-baseline counterexamples: `Confirmed Bug` / `Model Defect` / `Unjudged (pending repro)` | 0 / 0 / 0 on the fixed baseline (every check green) |
| `I_U` hash; `Cov_expr(U)`, `Cov_emergent(U)` and residual classes | not established: no frozen `I_U` is among this unit's inputs; not measured |
| `BDR_revert`, `BDR_mutant` with Clopper–Pearson 95% intervals | BDR_revert (reverts of the approved fixes RA' part R, R1, F01, applied by this unit, not blind): 3/3, [0.29, 1.00]; F02 not modelled, not tried. BDR_mutant (u1, S4-U09, not blind): 25/25, [0.86, 1.00]; u2a, u2b: no mutant table among the inputs |

## Read and maintain

A green run does not mean the implementation is proved: the proofs are of the design models; the code is validated
against the code models by bounded trace replay. The baseline here is the fixed one; there is no separate
required-fix contract because no known defect is reproduced.

After an upstream change, run unchanged first. Inspect all changes to covered state, including moved or new writers
(the drift check only sees anchored lines). Classify each change as no effect, model drift, intentional promise change
or possible code bug. Model drift and promise changes go to the property owner as a ticket; the coordinator re-pins
only after the recorded approval. Update the aligned revision only after successful alignment and a green run.

## Break/restore record

Checkout `ovnfs new --name s8-break` (the working copy); each break one line in place, so drift stays green and the
behavioural checks must find it. Predictions written 2026-12-19T15:18:48Z before any break; records and logs in
`verification/core/units/S8-U01/BREAK.md` and `breaks/`.

| Hazard | Timestamped prediction | Actual result | Restore result | Evidence |
|---|---|---|---|---|
| u1 RA' part R: `holder.ts:29` `expireLease(...)` -> `if (false) expireLease(...)` | 15:18:48Z: only `u1 traces` red, first divergence at a lease_expired refusal (model records, code does not) | only `u1 traces` red: `CONFORMANCE red: 349 traces, seed 0x5409, 9994 steps`; pinned trace 296 step 25 (KOpen/lease_expired: lease 3 released expired in the model, unreleased in the code), guided 0 step 26, exhaust 3 step 17, clockback 0 step 3 (KRenew/lease_expired) | line restored, `cmp` equal to the working copy, whose full run is green (`regression.log`) | `breaks/u1-break.log` |
| u2a R1: `supervisor.ts:174` -> stock wait (`await confirmed` only) | 15:18:48Z: only `u2a traces` red at env_childPublish, `recorded` model true code false | only `u2a traces` red: `CONFORMANCE red: 13 traces, seed 20261218, 377 steps`; trace 12 step 4 env_childPublish `s1.recorded: model true code false` (as S4-U08's unpatched run) | line restored, `cmp` equal to the working copy (green) | `breaks/u2a-break.log` |
| u2b F01: `transport.ts:346` -> also `c.blocked.add` on internal | 15:18:48Z: only `u2b traces` red in campaign openError at engine_openAny after an internal reply | `u2b traces` red: `openError_001 red at step 29 (engine_openAny)`, `NOT REACHED: open_internal_retried`, `CONFORMANCE red: 78 traces, seed 20261218, 4727 steps`; pins to witnesses PASS. Run killed during hazards (host stopped the launching worker and ovnfs); no complete log | NOT DONE: the checkout could not be remounted in the sandbox (`fusermount3: mount failed: Operation not permitted`); open | `BREAK.md` u2b row |

## Sources

- Frozen design specs: `verification/core/spec/{u1,u2a,u2b}` (coordinator pins `spec/PINS.sha256`, sha256 143450b8...;
  u1 `PINS.sha256` cc249265...); package copies byte-equal except u1's 17 rebuilt variants and hazards.tsv.
- Code models, anchors, drivers: S4-U09 (u1), S4-U08/u2a, S4-U10/u2b (byte-equal code models except u2b
  `campaign.qnt`).
- Proof status: S2-U17 PROOF.md (u1: C1-C6, C7c proved; C7, C8 checked only), S7-U02 (u2b C12, C13).
- Gate scripts: qstack frozen copy `tools-893eda18` (`tools/` here, byte copies, plus `tlc.json`).
- Toolkit tickets: `verification/core/TICKETS-qstack.md` Q4 (runner pin check) and Q9 (exact CONFORMANCE line),
  both handled here.
- This unit: `verification/core/units/S8-U01` (brief S8-U01, BREAK.md, regression.log, SIZE.md).
