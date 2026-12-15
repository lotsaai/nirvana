---
name: verify-lease-protocol
description: Use on ANY change to the lease protocol between nirvanad and workspaced - tasks.ts (claim, renew, cancel, sweep), sessions.ts (openSession, ingestEvents), holder.ts, the leases/sessions/events tables in packages/db/src/schema.ts, how nirvanad server.ts calls them, or how workspaced sends events/results under a lease. Runs the TLA+ model in verification/lease and tells you how to read, replay and update it.
---

# Verify the lease protocol

A model checker tries every order of the steps in a small model of the lease algorithm. It guards five promises
that tests only cover for the orders someone thought of:

1. **OneActiveLease**: a task never has two unreleased leases.
2. **NoStaleWrite**: an event or result is stored only under the task's active, unexpired lease, held by the
   sender (Ivan's rule: a stale holder's writes are rejected). The sender-owner part is exercised only by the
   `Rogue` write (a sender that is not the lease's worker); it assumes the connection's worker id is not forgeable.
3. **TerminalIsFinal**: a done, failed or cancelled task never changes status.
4. **OneResult**: a task stores at most one result and nothing after it.
5. **EveryTaskEnds**: every task reaches done, failed or cancelled (needs fairness, see the README).

Property 6 is a **known accepted risk** and is expected to fail: a result the worker queued whose lease expires
before delivery (disconnect longer than the TTL, backpressure, crash) is rejected as stale and the task is redone.
The check asserts that 6 still fails **and** that every loss has an expired lease (6b); `UNEXPECTED` means the
documented risk and the model no longer agree.

## 1. Does my change touch the verified code?

Coverage record (sync commit: **0bb58cc**, the commit the model was last confirmed to describe):

- `packages/nirvanad/src/tasks.ts`: `claim`, `renew`, `cancel`, `sweep`
- `packages/nirvanad/src/sessions.ts`: `openSession`, `ingestEvents` (not `cursorsFor`/`liveLeasesFor`: left out)
- `packages/nirvanad/src/holder.ts`: `holder`
- `packages/nirvanad/src/server.ts`: which handler calls which of the above (one handler = one atomic step) and `tick`
- `packages/db/src/schema.ts`: `leases` (unique index `leases_one_active`, `released_at`), `sessions`, `events`
- `packages/workspaced/src/transport.ts`, `outbox.ts`, `supervisor.ts`: only as "a worker may send an event or the
  result under a lease it believes it holds, at any time, even after losing it" (the model's `Send`)

Run `git diff 0bb58cc..HEAD --stat -- packages/nirvanad/src packages/db/src/schema.ts packages/workspaced/src packages/protocol/src/frames.ts`.
If a listed function changed (or a new function writes tasks, leases or events), go on. A pure rename, comment or
formatting change needs no model change, but still run step 2.

## 2. Run it

`bun run verify:lease` (about 50 s; safety, liveness and the expected failure) and `bun run verify:lease:mutants`
(about 10 s). Needs `java` (21) on PATH; `TLA2TOOLS=/path/to/tla2tools.jar` avoids the download. Both exit non-zero
on a surprise.

**A pass only means the model passes. The model does not read the code.** If your change touched a guard, go to
step 4 before trusting it.

## 3. Read a failure

Read the counterexample with the pstack `/statechart` skill (it shows each violated rule as the shortest path of
states). Each step is a model action named in the README table (`Claim`, `Expire`, `Sweep`, `Cancel`, `Send`,
`Deliver`, `Disconnect`, `Crash`, `Restart`). Translate it to code: `Deliver` is `ingestEvents` behind `holder`, and so on.

Then decide, never by weakening a property:

1. **Replay the path against the real code** as a `bun test` (no mocks: real db, call `claim`, advance the clock
   with the `now` option, `sweep`, then `ingestEvents` with the old lease id). If every step is possible and the
   property breaks, it is a **real bug**: fix the code (or, if you were not asked to, report it with the
   counterexample in code terms and the lines involved).
2. If a step cannot happen in the code, the model is wrong: fix the model so it matches the code, say what was
   wrong, and rerun.
3. If the code changed on purpose and the promise changed with it (cite the doc/test/commit), update the property
   text in `Lease.tla`, the README and this file together.

## 4. Update the model when the code changed

- Keep each action one atomic step (one transaction or handler) and name its function in the comment above it.
- A guard added, removed or moved in `claim`, `sweep`, `cancel`, `holder` or `ingestEvents` must appear, moved or
  removed, in the matching model action (README table: "Guard that enforces the property"). Guards are listed
  separately (owner, released, expired, session status, lookup by id) because some are redundant with others; a
  mutant that removes a redundant one passes (`DeliverNoLeaseId`), and the runner asserts that it does.
- Renewal: if `renewAll` starts renewing sessions with a queued result (or stops renewing others), change `Expire`'s
  `Timely` clause; property 6 may then hold, which the runner reports as `UNEXPECTED`. Do it from reading the
  code, **before** you look at the result.
- Then rerun both commands. After removing a guard from the model the matching mutant should now be the *model*
  (properties fail); after adding one, add a `Bug` switch + `mut-*.cfg` + a line in `scripts/verify-lease.sh` so
  the new guard is proven necessary (or recorded as redundant).
- Move the sync commit above and in the README "Checked against" **only after** you confirmed that the model
  describes the code at the new commit, and the command passes (property 6 failing as documented counts as passing).

## Files

`verification/lease/Lease.tla` (model), `*.cfg` (one per run), `README.md` (mapping, bounds, what is left out),
`scripts/verify-lease.sh` (the runner behind both bun scripts). CI job `verify` runs both.
