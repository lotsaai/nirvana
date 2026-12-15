# Lease protocol model (TLA+)

`Lease.tla` is a small abstract model of the lease algorithm between `nirvanad` (control plane) and
`workspaced` (worker daemon). It checks that **no order of steps** can break the properties below. It is not a
model of the code's plumbing (see "Left out").

Run: `bun run verify:lease` (properties, about 50 s on 2 cores) and `bun run verify:lease:mutants`
(every broken variant must fail, about 6 s). Needs `java`; `TLA2TOOLS=/path/tla2tools.jar` skips the download
of tla2tools v1.7.4 into `.tools/` (sha256 checked).

## Properties

1. **OneActiveLease**: a task never has more than one unreleased lease.
2. **NoStaleWrite**: every stored event and result was accepted under the task's active, unexpired lease, held by
   the sender, while the task was not terminal.
3. **TerminalIsFinal**: once a task is done, failed or cancelled it never changes status.
4. **OneResult**: a task stores at most one result, and nothing is stored after it.
5. **EveryTaskEnds** (liveness): every task reaches done, failed or cancelled. Fairness: sweep, claims,
   restarts, the agent's result and its delivery keep happening; at most `MaxFaults` disconnects/crashes happen
   ("the worker is eventually up"); under `Timely` a lease whose holder is connected, believes it and has not yet
   queued its result cannot expire (a session with a queued result stops renewing: `transport.ts renewAll`).
6. **ResultStored** (expected to FAIL, see below).

## Model action -> code

| Model action                  | Code                                                                      | Guard that enforces the property                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `Claim(w,t)`                  | `tasks.ts claim`                                                          | `t.status !== "queued"`, plus the partial unique index `leases_one_active` (`schema.ts`)                                   |
| `Expire(l)`                   | clock passing `leases.expires_at`                                         | none: a lease may expire at any moment (renewal is not modelled; `Timely` only for liveness)                               |
| `Sweep`                       | `tasks.ts sweep`                                                          | sets `releasedAt`; the lease's session becomes `interrupted`; requeue while `attempts < maxAttempts`, else `failed`        |
| `Cancel(t)`                   | `tasks.ts cancel`                                                         | refuses `done`/`failed`; releases the live lease, session `aborted`                                                        |
| `Send(w,l,kind)`              | worker outbox/transport                                                   | none: sends under a stale lease are allowed on purpose. Nothing follows the result (`outbox.ts enqueueIn` throws `closed`) |
| `Rogue(w,l,kind)`             | nothing honest (a buggy or hostile sender)                                | only in configs with `MaxRogue > 0`: any sender, any lease, a fresh item                                                   |
| `Deliver(m)`                  | `sessions.ts ingestEvents` (and `openSession`) calling `holder.ts holder` | below                                                                                                                      |
| `Disconnect/Crash/Restart(w)` | socket drop, daemon crash/restart                                         | none (faults); a crash forgets the worker's beliefs, durable writes stay in the network set                                |

`Deliver` is one `ingestEvents` transaction. A write already stored is a replay and writes nothing (`ingestEvents`
dedupes on `(session_id, seq)` and acks `inserted: 0` before any guard); an honest item for a lease whose result is stored
is a replay too (its seq is at or below the cursor). A fresh write needs all of: the lease named by the sender,
looked up by id, belongs to the sender (`holder`: worker; the task is the session's own); it is not released
(`holder`: `releasedAt`); it has not expired (`holder`: `expiresAt <= now`); and the lease's session is `running`
(`ingestEvents`: `s.status`). A `result` settles session, lease and task in the same transaction.

## Mutants (`Bug` constant)

Each removes one guard in the model. `verify:lease:mutants` asserts the outcome in the last column.

| Mutant                  | Code guard removed                                                                                                 | Outcome                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `DeliverNoOwnerCheck`   | `holder`: `lease.workerId !== a.workerId`                                                                          | NoStaleWrite fails (needs `Rogue`: workers only send under leases they were granted)                                                                     |
| `DeliverIgnoresExpiry`  | `holder`: `lease.expiresAt <= now`                                                                                 | NoStaleWrite fails (a write under an expired, unswept lease)                                                                                             |
| `DeliverAfterSettle`    | `holder`: `releasedAt !== null` **and** `ingestEvents`: `s.status !== "running"` (the two guards after the result) | OneResult fails (needs `Rogue`: a fresh second item after the result; honest resends are replays)                                                        |
| `DeliverNoLeaseId`      | `holder`: the lookup by lease id (it finds the task's active lease instead)                                        | **passes**: redundant. After a sweep the old session is `interrupted`, so `s.status` rejects the old write even if `holder` picked the replacement lease |
| `ClaimNoActiveCheck`    | `claim`: `status !== "queued"` **and** the `leases_one_active` index                                               | OneActiveLease fails                                                                                                                                     |
| `SweepNoReleaseNoIndex` | `sweep`: the `releasedAt` update, plus the unique index                                                            | OneActiveLease fails                                                                                                                                     |
| `SweepNoRelease`        | `sweep`: the `releasedAt` update (the index then blocks every new claim)                                           | EveryTaskEnds fails (liveness)                                                                                                                           |
| `CancelNoTerminalCheck` | `cancel`: the `done`/`failed` refusal                                                                              | TerminalIsFinal fails                                                                                                                                    |

Several guards are redundant on purpose (defence in depth: lease lookup, released flag, session status, unique
index). A mutant that removes only one of a redundant group does not fail; the model shows which groups they are.

## Known accepted risk (property 6, expected failure)

`expected-fail-result-lost.cfg`: _a result the worker queued is eventually stored, unless the task is cancelled._
It fails: **a queued result whose lease expires before it is delivered is rejected as stale (`stale_lease` or
`lease_expired`), and the task is requeued and redone under a new lease.** The result is not renewed once queued, so
the lease can expire on a disconnect longer than the TTL, on a backpressured send, or on a crash, or because the
lease had already expired while the agent finished. `result-loss-only-by-expiry.cfg` states what makes the
failure specific: _a queued result is eventually stored, or cancelled, or its lease expired_. It must hold, so
every lost result has an expired lease. `bun run verify:lease` requires "6 fails and 6b holds"; if 6 starts to hold
(someone makes the loss impossible) or 6b fails (a result is lost without an expiry), it prints `UNEXPECTED`.
Checked by hand: a scratch variant where a lease cannot expire while its worker believes it or has a queued result
turns the step to `UNEXPECTED`.

## Bounds and runs (2 CPUs)

| Run                                                                | Bounds                                                 | States, time    |
| ------------------------------------------------------------------ | ------------------------------------------------------ | --------------- |
| `safety` (1-4)                                                     | 2 workers, 2 tasks, MaxAttempts 2, no faults, symmetry | 1,022,343, 39 s |
| `safety-rogue` (1-4)                                               | 2 workers, 1 task, 2 rogue writes                      | 26,834, 2 s     |
| `safety-faults` (1-4)                                              | 2 workers, 1 task, 1 fault                             | 3,174, 2 s      |
| `liveness` (5)                                                     | 2 workers, 1 task, 2 faults, `Timely`, no symmetry     | 14,296, 3 s     |
| `expected-fail-result-lost` (6), `result-loss-only-by-expiry` (6b) | 2 workers, 1 task, 1 fault, `Timely`                   | 3,824, 2 s each |

Faults only remove abilities (a disconnected or crashed worker can send less), so a run without them covers every
unsafe order; `safety-faults` exercises the fault actions anyway. Liveness uses one task because slots are not
modelled, so a second task adds states and no behaviour (2 tasks, 1 worker passes too, 764k states, 113 s). Symmetry
over workers and tasks is used in safety runs only (sound for invariants, not guaranteed for liveness).

## Left out, and why that is safe

- Sockets, frames, `hello`/`hello_ok`, cursors, supersede (4409), backpressure close: they only delay, drop,
  reorder or repeat writes. The network is a set that never forgets, which already allows all of that.
- Outbox, `seq` numbers, resend-from-ack, batches, gaps: the write set already repeats writes; a replay is a
  no-op (unique `(session_id, seq)` key and cursor), covered by the existing tests. A write never shows a gap here.
- Offers, declines, tags, runners, capacity/slots: they only restrict which worker claims. (So liveness assumes a
  worker willing to claim; a task every worker declines stays queued, as documented in v0.md.)
- Renewal as messages: `renew` only moves `expires_at` later; modelled as "a lease may expire at any time", which
  includes every race with a renew. The one fact kept is that a queued result stops renewing.
- Sender identity: `holder` compares the lease's worker with the worker of the authenticated connection
  (`server.ts` passes `workerId` of the socket). Honest workers only send under leases they were granted, so the
  owner check is exercised only by `Rogue` writes (which stand for a sender that is not who it claims, i.e. a
  broken connection-to-worker binding). The model assumes the connection's worker id is not forgeable.
- The session's `session_id` is a separate id from the lease id in the code; it is folded into the lease id (one
  session per lease, `UNIQUE(lease_id)`), so the check `s.leaseId !== a.leaseId` is not modelled.
- `openSession` (shares `holder` with `ingestEvents`), event contents, result status values (a failed result
  settles like a completed one), a control plane restart (state is in SQLite).

## Checked against

Code at commit `0bb58cc` (main). See `.agents/skills/verify-lease-protocol/SKILL.md` for the coverage record.
