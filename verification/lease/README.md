# Lease protocol model (TLA+)

`Lease.tla` is a small abstract model of the lease algorithm between `nirvanad` (control plane) and
`workspaced` (worker daemon). It checks that **no order of steps** can break the properties below. It is not a
model of the code's plumbing (see "Left out").

Run: `bun run verify:lease` (properties, about 50 s on 2 cores) and `bun run verify:lease:mutants`
(every broken variant must fail, about 6 s). Needs `java`; `TLA2TOOLS=/path/tla2tools.jar` skips the download
of tla2tools v1.7.4 into `.tools/` (sha256 checked).

## Properties

1. **OneActiveLease**: a task never has more than one unreleased lease.
2. **NoStaleWrite**: every stored event and result was accepted under the task's active, unexpired lease, held
   by the sender, while the task was not terminal.
3. **TerminalIsFinal**: once a task is done, failed or cancelled it never changes status.
4. **OneResult**: a task stores at most one result, and nothing is stored after it.
5. **EveryTaskEnds** (liveness): every task reaches done, failed or cancelled. Fairness: sweep, claims,
   restarts, the agent's result and its delivery keep happening; at most `MaxFaults` disconnects/crashes happen
   ("the worker is eventually up"); under `Timely` a lease that its connected, believing holder renews cannot expire.
6. **ResultStored** (expected to FAIL, see below).

## Model action -> code

| Model action                  | Code                                                                      | Guard that enforces the property                                                                                                                                   |
| ----------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Claim(w,t)`                  | `tasks.ts claim`                                                          | `t.status !== "queued"` and the partial unique index `leases_one_active` (`schema.ts`)                                                                             |
| `Expire(l)`                   | clock passing `leases.expires_at`                                         | none: a lease may expire at any moment (renewal is not modelled; `Timely` only for liveness)                                                                       |
| `Sweep`                       | `tasks.ts sweep`                                                          | releases the lease (`releasedAt`), session `interrupted`, requeue while `attempts < maxAttempts` else `failed`                                                     |
| `Cancel(t)`                   | `tasks.ts cancel`                                                         | refuses `done`/`failed`; releases the live lease                                                                                                                   |
| `Send(w,l,kind)`              | `workspaced` outbox/transport sending under the lease it holds            | none: sends under a stale lease are allowed on purpose                                                                                                             |
| `Deliver(m)`                  | `sessions.ts ingestEvents` (and `openSession`) calling `holder.ts holder` | lease found by id with same task and worker; `releasedAt === null`; `expiresAt > now`; `s.status === "running"`; a `result` settles session, lease, task in one tx |
| `Disconnect/Crash/Restart(w)` | socket drop, daemon crash/restart                                         | none (faults); a crash forgets in-memory beliefs, durable writes stay in the network set                                                                           |

Mutants (`Bug` constant), each the model's version of removing one real guard:

| Mutant                  | Code guard removed                                                                                           | Caught by       |
| ----------------------- | ------------------------------------------------------------------------------------------------------------ | --------------- |
| `DeliverNoLeaseId`      | `holder`: lookup by lease id (any active lease of the task is accepted)                                      | NoStaleWrite    |
| `DeliverIgnoresExpiry`  | `holder`: `lease.expiresAt <= now`                                                                           | NoStaleWrite    |
| `DeliverAfterSettle`    | `holder`: `releasedAt !== null` and `ingestEvents`: `s.status !== "running"` (both guard "after the result") | OneResult       |
| `ClaimNoActiveCheck`    | `claim`: `status !== "queued"` and the `leases_one_active` index                                             | OneActiveLease  |
| `SweepNoReleaseNoIndex` | `sweep`: the `releasedAt` update, plus the unique index                                                      | OneActiveLease  |
| `SweepNoRelease`        | `sweep`: the `releasedAt` update (the index then blocks every new claim)                                     | EveryTaskEnds   |
| `CancelNoTerminalCheck` | `cancel`: the `done`/`failed` refusal                                                                        | TerminalIsFinal |

Several guards are redundant on purpose (defence in depth: status check and release check and unique index).
The model keeps them as separate switches so a mutant must remove the whole group to fail; a single removed
redundant guard is not a failure.

## Known accepted risk (property 6, expected failure)

`expected-fail-result-lost.cfg`: _a result the agent produced is eventually stored or the task is cancelled._
It fails. Counterexample: the worker produces its result (it is queued in the outbox and stops renewing), the
worker disconnects for longer than the lease TTL, the lease expires and the sweep requeues the task, the worker
reconnects and resends, `ingestEvents` rejects the result (`stale_lease`). The work is done again under a new
lease. `bun run verify:lease` asserts that this check still fails; if it ever passes, the documented risk and
the model no longer match.

## Bounds

Default run: 2 workers, 2 tasks, `MaxAttempts` 2 (so 4 lease ids), no faults (`safety`: 210k states, 9 s).
Faults only remove abilities (a disconnected or crashed worker can send less), so a run without them already
covers every unsafe order; `safety-faults` (2 workers, 1 task, 1 fault) exercises the fault actions anyway.
`liveness`: 2 workers, 2 tasks, 1 fault, no symmetry (228k states, 40 s). Symmetry over workers and tasks is
used in safety runs only (sound for invariants; TLC does not guarantee it for liveness).

## Left out, and why that is safe

- Sockets, frames, `hello`/`hello_ok`, cursors, supersede (4409), backpressure close: they only delay, drop,
  reorder or repeat writes. The network is a set that never forgets, which already allows all of that.
- Outbox, `seq` numbers, resend-from-ack, dedupe: the write set already repeats writes; duplicates are made
  harmless by the unique `(session_id, seq)` key and the cursor, covered by the existing tests.
- Declines, offers, tags, runners, capacity/slots: they only restrict which worker claims. (So liveness
  assumes a worker that is willing to claim; a task every worker declines stays queued, as documented in v0.md.)
- Renewal: `renew` only moves `expires_at` later; modelled as "a lease may expire at any time", which includes
  every race with a renew.
- Sessions as separate rows: the session's status mirrors the lease (running until released) and is folded into
  the lease's `released` flag. `openSession` shares the guards of `ingestEvents`.
- Event contents, result status values (a failed result settles the same way as a completed one).
- Control plane restart (state is in SQLite).

## Checked against

Code at commit `0bb58cc` (main). See `.agents/skills/verify-lease-protocol/SKILL.md` for the coverage record.
