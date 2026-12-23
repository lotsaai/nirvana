# Ledger replay in TypeScript

Run from the repository root with the existing Bun dependencies.

- `mise run test:design conformance` runs all four scenarios against [the application](application.ts). Each mismatch fails the suite.
- `mise run test:design guard` isolates claimFirstTest and startedRetryTest for regression checks.
- `mise run test:design traces` exports the three fixture traces below to ignored `verification/design-v0/connect/traces/` and requires the comparator to detect a simulated second settlement.

| Trace                   | States including reset | Expected behavior                                                                              |
| ----------------------- | ---------------------: | ---------------------------------------------------------------------------------------------- |
| renewFirstTest.itf.json |                      7 | Renewal at expiry restores running. The competing claim returns empty.                         |
| claimFirstTest.itf.json |                      8 | The successor holds a fresh lease. The former holder cannot renew or settle.                   |
| lostFinishTest.itf.json |                      4 | Both finishes succeed on the server. Only the retry response arrives. One settlement persists. |

[Replay.qnt](Replay.qnt) adds an explicit command to each imported Ledger transition because named Quint tests lack the built-in MBT action labels. [check.ts](check.ts) generates the three [original Race scenarios](../model/Race.qnt) in one batch, then calls Connect's named-test API serially. It compares all six Ledger variables at every step, accounting for the module prefix. The original and wrapped traces must agree, including the request, pre-state and complete job history. The separate target comparison covers the fields of [Observation](ledger.ts).

## Connecting an implementation

Pass an isolated target function to `replay(scenario, target)`. It receives only a command and returns an observation, synchronously or asynchronously. Reset provisions one queued job, two workers and TTL 2. Tick advances the test clock by one without a request. Rpc takes the operation, worker, logical token and response delivery flag. Other request fields use Protocol.request defaults, including Failed on Finish. A false delivery flag drops the response after processing. Instrument server decisions independently of client receipt.

Map real grant and execution IDs to the logical IDs in issuance order. Preserve old mappings for stale requests. Read the phase and terminal outcome, lease history, settlement count, clock, response code and receipt from the target. Other API payloads and projections need additional scenarios and adapter support.

## Application baseline at d550934

Bun 1.4.5, @firfi/quint-connect 4.0.0, Quint 0.35.0, TypeScript evaluator, seed 0x103, one sample per named run. The adapter uses a migrated in-memory control database and a temporary worker database.

- renewFirstTest failed at step 5 with lease_expired and a released lease at equality. The design expects renewed and Running.
- lostFinishTest failed at step 2 with no_such_session. The design permits failed completion without Start.
- claimFirstTest passed eight snapshots. Allowing a released holder to renew broke step 6.
- startedRetryTest passed five snapshots including a lost finish response, worker database reopen and resend with one stored result. Rejecting replay broke step 4. Both temporary faults were removed.

## Migration limits

Legacy C1–4 and C6–8 concerns split across the design projections. Attempt caps and a periodic sweeper are outside this design. C5 and C9–14 have bounded worker coverage of two lines including a partial write, duplicate drain, ordered ingestion, result closure, rejection of late enqueue, restart and acknowledgement. The old C11 and C15 fairness claims and C17 cancellation transport are outside application replay. The historical hazard matrix and line anchors were retired. This suite does not establish full equivalence or exercise live network, agents, forge or R2.
