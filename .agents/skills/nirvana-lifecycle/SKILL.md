---
name: nirvana-lifecycle
description: Use when changing or debugging Nirvana job dispatch, leases, worker recovery, checkpoints, publication, questions or settlement, or investigating v0 conformance and Quint proof failures.
---

# Nirvana lifecycle

## Choose the check

1. From the repository root, run `mise run test:design pins`. If a hash differs, identify the mismatched input before interpreting results. Do not refresh pins to clear an application failure.
2. Find the affected rule in `docs/design/v0.md`. For application changes, run `mise run test:design conformance` before editing. Keep the first divergence **per failing scenario** and inspect the remaining scenarios too.
3. Isolate the failure with `mise run test:design <phase>`:

| Symptom | Phase | Inspect |
| --- | --- | --- |
| Wrong response or durable state | `replay` | Directed and generated Ledger traces against local Wrangler |
| Wrong award, notification, PR reservation, reply or checkpoint access | `domains` | Registry, dispatch and question scenarios |
| Restart, retry, timing, agent, workspace or forge behavior | `daemon` | SDK adapters and worker lifecycle and publication probes |
| Schema or source constraint | `structure` | Structural lint, schema checks and static mutations |
| Model, proof or fixture failure | `design` | Isolate with `quick`, `proofs <module>`, `hazards`, `traces` or `assurance` |

`design` does not exercise the application. Check `verification/design-v0/evidence/coverage.md` for the scope of a proof.

## Trace the first divergence

Record the scenario, seed if generated, step, command, pre-state, expected and actual response and durable changes. Separate the server decision from delivery of its reply. Start at the first difference, not a later failed assertion.

- **Replay:** Follow `connect/Replay.qnt` → `model/Ledger.qnt` → `Protocol.transact` under `verification/design-v0/`. Compare the `connect/ledger.ts` observation with `connect/application.ts`. Check UUID v7 order before mapping IDs. Advance the test clock without an admin read: the read itself applies expiry.
- **Lease or report (§§5.3–5.4, 5.8):** Walk the ordered guards and both state tables. At the deadline, compare renewal first with claim first. Inspect the old and new leases, not just job status. Check implicit renewal separately from the report effect. For a lost finish reply, verify the retry returns the first answer and the result was written once.
- **Worker (§§5.5–5.9, 5.11):** Reconstruct socket state, answered calls, lease confirmations, pending reports and process state across restart. Check that every held lease was reconfirmed or refused before replay. Distinguish a recorded stop reason from the harness exit status.
- **Publication or reply (§§5.10, 5.15):** Identify the current holder and the source execution(s) named in its claim. Check read authorization separately from object presence. Distinguish a failed read, missing checkpoint, absent diff and empty diff. Compare the last acknowledged report with the fetched branch, execution trailer and PR before deciding what can be repeated.

Check `verification/design-v0/connect/README.md` for fixture contracts. If the observation or binding disagrees with the design, report the minimal trace and rule for independent review. Never change the design, harness, tasks or pins to make an application pass.

## Verify the fix

Rerun the affected phase, then `mise run test:design conformance` after application changes. A mutation counts only when the unmodified case passes and the mutation fails the intended assertion. An uncalibrated case is not a pass. Use `mise run verify` for the full repository gate.
