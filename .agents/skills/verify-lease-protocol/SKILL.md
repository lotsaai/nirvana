---
name: verify-lease-protocol
description: Use on ANY change to the lease protocol between nirvanad and workspaced - tasks.ts (claim, renew, cancel, sweep), sessions.ts (openSession, ingestEvents), holder.ts, the leases/sessions/events tables in packages/db/src/schema.ts, how nirvanad server.ts calls them, or how workspaced sends events/results under a lease. Runs the Quint specs in verification/lease (refinement, inductive invariant, liveness, mutants) and tells you how to read, replay and update them.
---

# Verify the lease protocol

`verification/lease` holds a Quint spec of what the lease protocol must achieve (`LeaseSpec.qnt`), a protocol that
achieves it (`LeaseProtocol.qnt`, with one named operator per check the code makes in `LeaseGuards.qnt`), and checks
that the second refines the first. The README has the hierarchy, the refinement mapping, the action -> code -> guard table
and the mutant table. What the checks guard:

1. At most one result per task, done or failed (`ingestEvents` settles `completed`, `failed` or `aborted`); a done task has a result, and a task with a result is terminal; terminal states never change; nothing is accepted
   after the result (`LeaseSpec` theorems, reached through the `refines` check and the invariants).
2. Attempts never interleave in a task's log: only the attempt that owns the task writes (Ivan's rule: a stale holder's
   writes are rejected).
3. Every task ends (`everyTaskEnds`, with fairness and finitely many faults). It **assumes an eligible worker eventually claims a
   queued task**: placement and declines are left out, and `workspaced` `transport.ts:236` (`onOffer`) declines a task whose
   workspace an earlier session of this worker still keeps, so with no other eligible worker the real task can stay queued.
4. **Proved**, not just checked: the inductive invariant holds for executions of ANY length at 1 task, 3 workers, 2
   attempts (Apalache). A proof for all sizes (TLAPS) is not done, and Veil refused the spec (README).
5. **Accepted risk**, expected to fail: `everyResultStored`. A result a worker queued whose lease is gone before delivery is
   rejected as stale and the task is redone. `resultStoredUnlessLeaseGone` and `discardsJustified` must keep holding:
   they say every loss has the lease gone first. `UNEXPECTED` on one of these means the documented risk and the model
   no longer agree.

## 1. Does my change touch the verified code?

Coverage record (sync commit: **0bb58cc**, the commit the model was last confirmed to describe):

- `packages/nirvanad/src/tasks.ts`: `claim`, `renew`, `cancel`, `sweep`
- `packages/nirvanad/src/sessions.ts`: `ingestEvents` (`openSession` is covered only by the model-based test; `cursorsFor` and `liveLeasesFor` are left out)
- `packages/nirvanad/src/holder.ts`: `holder`
- `packages/nirvanad/src/server.ts`: which handler calls which of the above (one handler = one atomic step) and `tick`
- `packages/db/src/schema.ts`: `leases` (unique index `leases_one_active`, `released_at`), `sessions`, `events`
- `packages/workspaced/src/transport.ts`, `outbox.ts`, `supervisor.ts`: only as "a worker may send an event or the
  result under a lease it believes it holds, at any time, even after losing it", and when it drops a queued result

Run `git diff 0bb58cc..HEAD --stat -- packages/nirvanad/src packages/db/src/schema.ts packages/workspaced/src packages/protocol/src/frames.ts`.
If a listed function changed (or a new function writes tasks, leases or events), go on. A pure rename, comment or
formatting change needs no model change, but still run step 2.

## 2. Run it

`mise run verify:lease` (about 10 minutes: refinement, invariants, induction, liveness, accepted risk) and
`mise run verify:lease:mutants` (about 2.5 minutes). `mise run verify:lease:mutants:induction` adds the induction step to
every mutant (about 55 minutes; run it when you change `LeaseInductive.qnt`). They need `quint` 0.35.x
(pinned with Java 21 in `mise.toml`, so `mise run` has them); Quint downloads Apalache on first use. On a small
machine keep the heap down: `TLC_HEAP=1200m` is the default, because Quint's own default (8 GB) gets a 2 GB container
killed. Both commands exit non-zero on a surprise and name the check and print its output.

`mise run verify:lease:mbt` (about 15 seconds) is the model-based test: Quint generates seeded runs from `LeaseMbt.qnt`, a bun
test replays every step against the real `claim`, `renew`, `cancel`, `sweep`, `openSession` and `ingestEvents` (real
SQLite, injected clock) and compares the real tables with the model after each step. `MBT_SEED`, `MBT_TRACES` and `MBT_STEPS`
override it. Without `quint` on PATH the plain `bun test` skips it with a warning; this task fails instead. It runs for any change to the code in step 1, and fails when the code and the model disagree.

**A pass of the Quint checks only means the model passes; the model-based test is what reads the code, and only on the
runs it generates.** If your change touched a guard, go to step 4 before trusting either. The Quint skills (`quint-lang`, `quint-modeling`, `quint-verification`, from
`quint-co/quint`) cover the language and the tools if you need them.

## 3. Read a failure

Read the counterexample with the pstack `/statechart` skill (it shows each violated rule as the shortest path of
states). Each step is a protocol action named in the README table (`claim`, `expire`, `sweep`, `cancel`, `deliver`,
`learn`, `sendWrite`, `sendResult`, `discard`, `crash`). Translate it to code: `deliver` is `ingestEvents` behind `holder`, and so on.
Two assumptions limit what a trace proves: `discard` over-approximates the worker (it drops a result on any nack or
expiry, while the worker reconnects and checks the server's cursor first, so a trace with `discard` may not replay: this
is true of `open-always-rejects`, `sweep-no-release` and `results-never-delivered`; the result-loss finding is an upper
bound), and `claim` opens the session in the same step (the separate `openSession` transaction, which can fail, is not
modelled, so its fencing and uniqueness are not covered).
A failed `proof-step` shows a state that satisfies `indInv` and a step that leaves it: if the state is reachable,
a property is broken; if not, `indInv` is missing a fact (add it to `LeaseInductive.qnt` and rerun).

**A model-based failure** prints `mbt FAILED: seed S, N traces, at step: <action> <picks> -> real: <call result>` and the
first difference, `path: model=… real=…` (a refusal is compared with its reason, and a delivery with its ack and the session cursor). Rerun it with `MBT_SEED=S MBT_TRACES=N mise run verify:lease:mbt`. The step is already a
replay against the real code, so skip the "replay" below: decide whether the code or the model is wrong. The README
section "Model-based test" lists what is compared, how the two simplifications are handled and what is not covered
(placement, `server.ts`, payloads and batches, gaps, worker code, the real clock; a redundant guard cannot be shown necessary).

Then decide, never by weakening a property:

1. **Replay the path against the real code** as a `bun test` (no mocks: real db, call `claim`, advance the clock
   with the `now` option, `sweep`, then `ingestEvents` with the old lease id). If every step is possible and the
   property breaks, it is a **real bug**: fix the code (or, if you were not asked to, report it with the
   counterexample in code terms and the lines involved).
2. If a step cannot happen in the code, the model is wrong: fix the model so it matches the code, say what was
   wrong, and rerun.
3. If the code changed on purpose and the promise changed with it (cite the doc/test/commit), update the theorem
   in `LeaseSpec.qnt`, the README and this file together.

## 4. Update the model when the code changed

- Keep each action one atomic step (one transaction or handler) and name its function in the README table.
- A guard added, removed or moved in `claim`, `sweep`, `cancel`, `holder` or `ingestEvents` changes the matching operator
  in `LeaseGuards.qnt` (or adds one, called from the action in `LeaseProtocol.qnt`; keep the order of `deliver` as the code's).
  Some guards back each other up (owner and holder, open and released, claim's unique-index test and sweep's release); a
  mutant that removes a redundant one passes, and the runner asserts that it does.
- Each guard needs a mutant in `verification/lease/mutants.txt`: a line `mutant|name|instance|check|caught or passes|induction`
  and one `edit|file|operator|replacement line` for each operator it replaces. The runner fails if an edit changes nothing.
- Renewal: if `renewAll` starts renewing sessions with a queued result (or stops renewing others), the abstract
  time (`expire`, and `discard`'s clock) may no longer be pessimistic enough; read the code **before** you look at the
  result of `everyResultStored`, which may then hold, and the runner reports `UNEXPECTED`.
- Replay every counterexample you accept as a finding with a `bun test`, as in step 3.
- A new action or a changed outcome of a function goes into `LeaseMbt.qnt` (an action with its `say(outcome, ...)`) and into
  `test/mbt/lease-driver.ts` (a pick schema, a handler, its row in the compared state); keep what the test checks listed in the README.
- Then rerun the commands (including `verify:lease:mbt`). After removing a guard from the model the matching mutant becomes the model (checks fail); after
  adding one, add its mutant so it is proven necessary (or recorded as redundant).
- Move the sync commit above and in the README "Checked against" **only after** you confirmed that the model
  describes the code at the new commit, and the commands pass (`everyResultStored` failing as documented counts as passing).

## Files

`verification/lease/`: `LeaseSpec.qnt` (what must be true), `LeaseProtocol.qnt`, `LeaseGuards.qnt`, `LeaseTypes.qnt`,
`LeaseInductive.qnt` and `LeaseProof.qnt` (the proof and its size), `Lease.qnt`, `LeaseLive.qnt`, `LeaseSpecCheck.qnt`
(the sizes of the runs), `LeaseMbt.qnt` (the actions the model-based test drives), `mutants.txt`, `README.md`.
`scripts/verify-lease.sh` runs the Quint checks. `packages/nirvanad/test/mbt/` is the model-based test (`lease-driver.ts`, `lease.mbt.test.ts`).
CI job `verify` runs `verify:lease:mbt`, `verify:lease` and `verify:lease:mutants`.
