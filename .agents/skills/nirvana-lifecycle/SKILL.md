---
name: nirvana-lifecycle
description: Check Nirvana job leases, expiry, settlement and worker delivery before and after edits to nirvanad, workspaced, db, protocol, docs/design/v0.md or verification/design-v0. Use for Quint proofs, replay failures and v0 conformance.
---

# Nirvana lifecycle

A replaced holder must never settle the job. Losing a finish response must never settle it twice. Otherwise two workers can publish competing outcomes or a completed result can disappear.

Run `mise run test:design conformance` before and after changes. It uses Quint Connect to compare the current TypeScript against the v0 contract and returns nonzero on any difference. Inspect each scenario, including passes after a failure. Use `mise run test:design guard` for just the two previously matching scenarios. A guard pass alone does not establish conformance.

Run `mise run test:design` for pins, quick checks, proofs, trace export and negative control. `mise run verify --full` also runs normal project checks, tests and strict application replay. Use the individual phases `pins`, `quick`, `proofs` and `traces` with `mise run test:design` to isolate a failure. Use the repository toolchain and installed dependencies. The checked versions are Quint 0.35.0, Veil 2.0 with Lean 4.35.0, Bun 1.4.5 and @firfi/quint-connect 4.0.0.

## Coverage and sync

Last checked application mapping at `d5509347d3a411c0bde7db98331af0949b1a7036`. This is a sync point for the adapter, with two known deviations. It is not a claim of full agreement.

- In `verification/design-v0/model/`, Ledger.call wraps Protocol.transact. Safety.lean proves oneUnreleased, oneActive, oneSettlement, oneRecorded, irreversible, questionEnds and refusalFence by reachability induction for arbitrary workers, inputs and positive TTL. These are design theorems. See `verification/design-v0/evidence/coverage.md` for the other projections and the limits on progress.
- In `verification/design-v0/connect/`, Replay.qnt attaches commands. ledger.ts decodes the trace. application.ts calls the real code with one task, two online workers, TTL 2 and an injected clock. Each server mutation corresponds to one database transaction. Check the full trace one command at a time. Worker queueing, server ingestion, local acknowledgement and restart are separate effects sampled around that transaction. The target snapshots are quiescent reads.
- `packages/nirvanad/src/tasks.ts` createTask, claim, renew and getTask use `packages/nirvanad/src/holder.ts` holder and expireLease for ownership and expiry. In claimFirstTest the successor claims at equality and both old renewal and old finish must be stale. In renewFirstTest the original holder renews first. At sync the code released the attempt and returned lease_expired where §§5.4 and 5.8 require renewed.
- `packages/nirvanad/src/sessions.ts` openSession, ingestEvents and readTranscript cover start, failed result and retry. In lostFinishTest no session exists. At sync ingestion returned no_such_session instead of accepting a sessionless finish under §5.4. In startedRetryTest the result survives a lost reply, worker restart and identical resend. Count stored result events independently of successful responses.
- `packages/workspaced/src/` store.ts journalClaim, tail.ts drain, outbox.ts enqueueResult, page and ack cover two lines including a partial write, result closure, retained order and retry. Check db.ts, schema.ts and redact.ts when these boundaries change. Check `packages/db/src/{sqlite,schema}.ts`, both database migration directories and `packages/protocol/src/{ids,frames}.ts` for changes to IDs, storage and payloads.

## Triage

1. Compare the failing command and both observations with `docs/design/v0.md`. Check the clock, ID mapping, archived releases and loss injection before assigning a code fault. A missing API is a finding. Never fabricate a Start or hide a refusal.
2. Check the transaction boundaries and new writers. Run the traces phase to distinguish a broken wrapper or comparator from an application mismatch. The scripted fixture is only a driver check. Real network, forge, R2, agent processes and worker scheduling are outside application replay.
3. Keep a failing trace and its first difference. Report design ambiguities separately. Do not edit product behavior or weaken the model to clear a failure. An intentional design revision needs updated properties, proofs, directed cases, coverage and reviewed hashes.
4. Inspect changes since the sync commit with `git diff d5509347d3a411c0bde7db98331af0949b1a7036 -- packages docs/design/v0.md`. Move both commit references forward only after confirming the mapping against the new code and rerunning the checks. Use /maintain-formal-verification-skill for that review.
