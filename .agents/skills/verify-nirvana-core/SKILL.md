---
name: verify-nirvana-core
description: "Check leases (C1-C8), agent output -> outbox (C9-C11) and outbox -> nirvanad (C12-C17) of nirvanad and workspaced for changes to packages/nirvanad, packages/workspaced, packages/db or packages/protocol; run before and after those edits."
---

# verify-nirvana-core

One command, six checks per area, the fixed seq-free baseline only (no defect reproductions, no stock models). Run it
on every change to `packages/nirvanad`, `packages/workspaced`, `packages/db` or `packages/protocol`.

## Promise and scope

Three areas, each a directory of `verification/regression`: leases (`u1`), agent output -> outbox (`u2a`), outbox ->
nirvanad (`u2b`). Events carry worker-made UUID v7 ids; there is no integer `seq` anywhere.

- **Approved properties** (owner-approved and frozen, copied here byte for byte; restated over event ids and list
  positions on 2026-12-20 when `seq` was removed; harm: a task run twice or lost, an event lost, duplicated or
  reordered, a cancel ignored):
  - leases (`u1/spec/props.qnt`): C1 at most one unreleased lease per task; C2 only the holder of a live lease
    writes (renew, session_open, session_events); C3 nothing is stored after a session's result, and a session has at
    most one result; C4 a stored result settles session, lease and task; C5 the stored ids of a session are distinct
    and each batch extends the stored list as a prefix of the emitted events in emit order (ids already stored are
    skipped; an id stored under another session is refused `bad_frame`); C6 a dead lease's task counts as
    queued/failed; C7 an expired lease ends (takeover, reported statuses); C7c a `lease_expired` answer records the
    expiry; C8 at most MAX_ATTEMPTS attempts, and a task shown failed stays failed (a cancel of it is refused).
  - agent output -> outbox (`u2a/spec/props.qnt`): C9 every complete non-empty line becomes exactly one outbox item
    under its own id, in line order; C10 nothing is enqueued after the result; C11 every pending line is eventually
    enqueued (temporal, under engine fairness).
  - outbox -> nirvanad (`u2b/spec/props.qnt`): C12 nirvanad stores a gap-free prefix of the emitted items in emit order;
    C13 only stored items are deleted from the outbox (lease-loss exception); C14 a session is closed only after its
    result is stored; C15 progress (temporal); C17 a cancel stops sending and interrupts.
- **Aligned source**: the working copy on `0cfc31f` with the seq removal applied (events identified by UUID v7, ack
  and hello_ok name stored ids, nirvanad refuses an id stored under another session). Anchor files name the lines.
- **Model action/variable => path:line => atomicity**: the anchor files, checked by the drift check on every run:
  `u1/anchors.tsv` (126 rows), `u2a/anchors.tsv` (118), `u2b/anchors.tsv` (180); columns state_field, site, kind,
  status (modeled / assumed_env / out_of_scope), model_action, reason, quoted_code.
- **Domains, assumptions, unobserved state, non-goals**: approved assumes only — leases `leaseIdsBelowBig`,
  `maxAttemptsPos` (`u1/spec/APPROVED.tsv`, the same two in `u1/code/ASSUMES.tsv`); agent output -> outbox and
  outbox -> nirvanad none (`APPROVED.tsv` empty). Not covered: the session lifecycle beyond these steps, the real
  worker daemon process, real time (clocks are injected), the sweep timer (fired as a model step), network beyond one
  WebSocket per worker.

## Run

From the repository root:

```sh
mise run test:regression            # all areas; also run by mise run verify --full
mise run test:regression u1         # one area: u1 | u2a | u2b
S4_PACKAGES=<checkout>/packages mise run test:regression   # another copy of the code
```

Dependencies: quint, java, python and bun pinned in `mise.toml`; Veil with Lean v4.35.0 is quint's own install in
`~/.quint/veil`; the repository's `node_modules` (`@firfi/quint-connect`, `effect`, `zod`). `quint verify` runs only on
`--server-endpoint=localhost:8930`; JVM heap 4 GB (`JVM_ARGS`, `tools/tlc.json`). No network. Scratch output goes to
`verification/regression/.work/` (logs, staged proof-test copies) and `<area>/tmp`, `<area>/traces`,
`<area>/spec/_apalache-out` (all gitignored); the runner (`.mise/tasks/test/regression.ts`) deletes them at its start,
so no check can read an earlier run's output. Traces are regenerated from fixed seeds, never stored.

Expected output: one `PASS` line per check, then `REGRESSION green: 39 checks, <seconds> s, logs ...` and exit 0.
Any `FAIL` line names its log; the run then ends `REGRESSION red` with exit 1.

Measured on the working copy (2026-12-20): `REGRESSION green: 39 checks, 2007 s` (about 33 min); per area leases
757 s (traces 230 s, hazards 212 s, proof test 138 s), agent output -> outbox 371 s (traces 194 s), outbox ->
nirvanad 879 s (traces 653 s, proof test 38 s). The earlier seq package took 1349 s for 27 checks; the increase is
the proof tests, the bounded runs of the frozen specs' records (u2a's TLC instanceDeep and instanceRealChild, u2b's
exhaustive instance1 and sampled instance2) and the extra witnesses and hazard lists.

Every quint run goes through `tools/quint_gate.py` with its own timeout; the runner adds an outer timeout and kills the
check's process group. Missing inputs, timeout, unknown, error, empty exploration and incomplete checks never pass:
each check passes only on exit 0 and its exact success line (`VERDICT PASS`/`OBSERVED`, `OK anchors`, the exact
`CONFORMANCE` line, `trace coverage OK`, `hazards OK`, the proof-test condition below).

## Gates

The six checks, in order, per area (the runner prints one line each):

1. **Pins** (`pins`): `sha256sum --check --strict PINS.sha256` over every file of the package (this skill and the
   runner included), `tools/check_spec_pins.sh` on every file of `<area>/spec/PINS.sha256` (model, properties,
   instances, hazard lists, variants, approved assumes, proof, proof-test table) and `tools/check_assumes.py` with
   `APPROVED.tsv`; the same on the code model `<area>/code` with `ASSUMES.tsv`. Each driver also re-checks its code
   model's pins and assumes before it generates.
2. **Drift** (`drift`): `tools/check_anchors.py --source-root <parent of S4_PACKAGES> --anchors <area>/anchors.tsv`:
   every anchored line still holds its quoted code. It does not find new writers: inspect any new or moved write of
   covered state by hand (see Read and maintain).
3. **Proof, bounded checks, witnesses**:
   - proved (Veil, Lean kernel, `quint verify --backend veil --proofs`): leases `inv_C1`-`inv_C6`, `inv_C7c`
     (`u1/spec/Proof.lean`); outbox -> nirvanad `C12_StoredPrefix`, `C13_DeleteOnlyStored` (`u2b/spec/Proof.lean`).
     For every value of the constants, of the design model only.
   - checked, bounded: leases `inv_C7`, `inv_C8`, `inv_Obs` one run each on `instance_min` (TASKS {1}, WORKERS {1,2},
     SESSION_IDS {1,2}, LEASE_IDS {1,2,3}, EVENT_IDS {1,2,3}, TTL 2, MAX_TIME 4, MAX_ATTEMPTS 2; 30 steps, 50000
     samples, seed 1) and `inv_C7 inv_C8` on `instance_att3` (LEASE_IDS {1..4}, MAX_TIME 6, MAX_ATTEMPTS 3; 30 steps,
     10000 samples, seed 1); agent output -> outbox `C9 C10` sampled on `instance` (1 session, MAX_LINES 3, PER_TX 2,
     MAX_CRASHES 2, MAX_INTERRUPTS 1, EVENT_IDS 4; 30 steps, 20000 samples, seed 1), `C9 C10` exhaustively and `C11`
     with liveness by TLC on `instance` and `instanceDeep` (MAX_LINES 4, MAX_CRASHES 3, EVENT_IDS 5), `C9 C10` by TLC
     on `instanceRealChild` (no empty lines), `C9 C10` sampled on `instanceNext` (2 sessions, EVENT_IDS 10; 40 steps,
     20000 samples, seed 1); outbox -> nirvanad `C12 C13 C14 C17` by Veil's explicit-state checker over every reachable
     state of `instance1` (1 session, EVENT_IDS 2, PAYLOADS 2, BATCH 2, MAX_INFLIGHT 2, CHAN_CAP 3, one disconnect,
     crash and loss, LEASE_EVENTS 2), sampled on `instance2` (2 sessions, CHAN_CAP 4, LOSSES 2; 50 steps, 20000
     samples, seed 11), and `C15` by Veil over every reachable product state of `instanceLive` (PAYLOADS 1,
     LEASE_EVENTS 1). The larger `instanceLive2` timed out at 1800 s when the specs were frozen: not run, not a pass.
   - witnesses (non-vacuity), one `--observation` per run, each must be `OBSERVED`: leases 19 on `instance_min` (30
     steps, 50000 samples, seed 1) and `w_C5_foreignIdRefused` on `instance_min_guide.qnt --step=guideStep` (a
     narrowing of `step`, used only for this witness); agent output -> outbox 8 on `instance` (25 steps, 20000 samples,
     seed 1); outbox -> nirvanad 11 on `instance1` (40 steps, 50000 samples, seed 7).
4. **Trace regression** (`traces`, `trace coverage`): each area's quint-connect driver generates traces of its code
   model from fixed seeds and replays them against the code under test, comparing the state after every step. The
   last line must equal exactly:
   - leases: `CONFORMANCE green: 3090 traces, seed 0x5409, 94090 steps` (1000 traces each of the pinned instance,
     guided, exhaust; twotask 50; clockback 20; foreign 20: a batch holding an id stored under another session is
     refused `bad_frame`);
   - agent output -> outbox: `CONFORMANCE green: 120 traces, seed 20261218, 3720 steps` (60 pinned + 60 campaign);
   - outbox -> nirvanad: `CONFORMANCE green: 78 traces, seed 20261218, 4758 steps` (60 steps; campaigns lostAck,
     closed, sendThrows, ingestError, openError, openLost, openRefused 3 each, expired 12, blocked 10, helloRace 5,
     random 30; each of the ten directed targets reached; the full campaign of 800 traces is reduced here for time).
     Then `tools/trace_coverage.sh <area>/ACTIONS.txt` over every trace of the run: every model action occurs.
     The exact line fixes the trace and step counts, so a run that stops early or replays fewer traces is red.
5. **Hazard regression** (`hazards`): `tools/hazards.py` on each hazard list: leases `hazards.tsv` (19 variants) on
   `instance_min` (30 steps, 50000 samples, seed 1), `hazards_guide.tsv` (`v_C5_foreignIdSkipped` must lose
   `w_C5_foreignIdRefused`) on `instance_min_guide.qnt --step=guideStep`, and the package-side `hazards_directed.tsv`
   (`v_C8_cancelExpiredAtMax`) on `guided_cancel.qnt --step=gstep` (task 1 only, 30 steps, 100000 samples, seed 1);
   agent output -> outbox 14 variants on `instance` (25 steps, 20000 samples, seed 1); outbox -> nirvanad 15 on
   `instance1` (40 steps, 50000 samples, seed 7). Each weakened variant must violate its invariant, each
   over-restricted one must lose its witness.
6. **Proof test** (`proof test`, proved areas only): the area's `Proof.lean` through the same Veil gate against every
   variant that targets a proved invariant, listed in `<area>/spec/PROOF-TEST.tsv` (variant, targeted invariant, that
   invariant's lemma): leases 10 variants (`v_C1_claimAnyStatus`, `v_C2a/b/c`, `v_C3_noCutAfterResult`,
   `v_C4_settleKeepsTask`, `v_C5_storesStoredId`, `v_C5_reversedBatch`, `v_C6_reportStored`,
   `v_C7c_expiredNotRecorded`), outbox -> nirvanad 6 (`c12_gap`, `c12_storesStoredId`, `c13_ackOnSend`,
   `c13_stallDrops`, `c13_interruptLiveLease`, `c13_helloDeletesListed`). Each variant is staged under
   `.work/pt/<area>/<variant>` as `model.qnt` beside the pinned `props.qnt` and `Proof.lean`, with fresh pins. The
   check passes only if no run is `VERDICT PASS` and, in every run, the targeted invariant's lemma is reported broken
   by its `#print axioms` audit: the actual audit line lists `sorryAx` or any axiom besides `propext`,
   `Classical.choice`, `Quot.sound` (`v_C7c_expiredNotRecorded` leaves `inv_C7c_of` as its own axiom, reported by
   `#guard_msgs`). A Lean failure shows the proof does not cover the variant; the hazard gate shows the violation.

`guided_cancel.qnt` is package-side (not in the frozen specs): the earlier directed run rebuilt on the seq-free model
(`EVENT_IDS {1,2,3}` in place of `MAX_SEQ 3`); its step only narrows `step` to task 1's claim, renew, read, sweep,
tick and cancel. It, `hazards_directed.tsv`, `PROOF-TEST.tsv` and the empty `APPROVED.tsv` of agent output -> outbox
and outbox -> nirvanad are appended to the frozen `<area>/spec/PINS.sha256`; every frozen line is unchanged.

Counterexample triage replays on the actual code and separates property, model, instrumentation and code failures.

## Triage rules

A red check is a ticket that records code fault or design gap; the property owner decides it. Never re-pin, widen a
bound or edit a model to make a run green.

| Red check                       | Read first                                          | Usual cause                                                                                | Route                                                                                                                                     |
| ------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| pins                            | the mismatching file                                | a package file changed                                                                     | coordinator re-pins only after the owner's recorded approval                                                                              |
| drift                           | the `ERROR` rows                                    | an anchored line moved or changed                                                          | moved, same code: update the row's line (no effect) and re-pin; changed writer or new writer of covered state: model drift -> S3, then S4 |
| proof                           | quint's output above `VERDICT`                      | a toolchain change (Veil/Lean) or a pinned file changed                                    | S7                                                                                                                                        |
| bounded / witnesses             | the counterexample trace                            | a design defect, or a model too narrow (`NOT_OBSERVED`)                                    | S2 / S6                                                                                                                                   |
| traces                          | `FIRST DIVERGENCE`, the compared fields, the action | the code changed behaviour (code fault), or the model no longer matches intended behaviour | replay the trace on the code; code fault -> S6 (fix in code); intentional change -> S2 promise ticket; model drift -> S3 + S4             |
| trace coverage                  | the action with count 0                             | the code model or campaigns changed                                                        | S4                                                                                                                                        |
| hazards                         | the variant that passed                             | the model or properties changed under the hazard                                           | S2 / S4                                                                                                                                   |
| proof test                      | the variant's section of the log                    | the proof no longer depends on the guard the variant removes (proof too weak), or Veil     | S7                                                                                                                                        |
| any `TIMEOUT`, `ERROR`, `EMPTY` | the log                                             | tool or resource fault                                                                     | fix the cause and rerun; never counts as pass                                                                                             |

## Read and maintain

A green run does not mean the implementation is proved: the proofs are of the design models; the code is validated
against the code models by bounded trace replay. The baseline here is the fixed one; there is no separate
required-fix contract because no known defect is reproduced.

After an upstream change, run unchanged first. Inspect all changes to covered state, including moved or new writers
(the drift check only sees anchored lines). Classify each change as no effect, model drift, intentional promise change
or possible code bug. Model drift and promise changes go to the property owner as a ticket; the coordinator re-pins
only after the recorded approval. Update the aligned source only after successful alignment and a green run.

## Sources

- Frozen design specs: manifest sha256 `dc26f47fdf5c0a5aadf2d1bbd86ba2025760a201352c294bc477aa51813d8ad2`; models
  leases `cb70d7fc...` (props `711734a5...`, Proof.lean `f59f59ae...`), agent output -> outbox `87112e01...` (props
  `34b59349...`), outbox -> nirvanad `6c618304...` (props `e85c3d37...`, Proof.lean `0deda282...`). Package copies are
  byte-equal; `PINS.sha256` of each area adds only the package-side files named above.
- Code models, anchors, drivers: the seq-free alignment of each area, byte-equal.
- Toolchain: quint 0.35.0, Veil 57447722, Lean v4.35.0.
