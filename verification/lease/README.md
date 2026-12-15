# Lease protocol verification (Quint)

The lease protocol between `nirvanad` (control plane) and `workspaced` (worker daemon), written the way the
published Paxos and two-phase-commit specs are: a tiny spec of **what must be true**, a protocol of **how it is
achieved**, and a checked **refinement** between them. The Quint CLI runs every tool.

```
LeaseSpec      46 lines   what the protocol must achieve: no leases, workers or messages
   ^  refines (checked by TLC)
LeaseProtocol 171 lines   how it is achieved: leases, sessions, a grow-only message set, stale workers
   |  uses LeaseGuards    16 lines, one operator per check the code makes (mutants replace exactly one)
   |  LeaseTypes          20 lines, the vocabulary shared by all of them
   '- LeaseInductive      34 lines, the inductive invariant `indInv` (the proof)
```

`mise run verify:lease` (about 10 minutes: the induction step takes 4.5 minutes and the generator-closure check 3) runs every check below and fails on a surprise.
`mise run verify:lease:mutants` (about 2.5 minutes) breaks one guard at a time. `mise run verify:lease:mutants:induction`
adds the induction step to each mutant (about 55 minutes: each mutant adds a 4.5 minute induction step). They need `quint` 0.35.x and `java` 21, both pinned in `mise.toml`; Quint downloads Apalache on first use. `mise run verify:lease:mbt` (about 15 seconds) replays the model against the real code, see below. CI job `verify` runs the first two and that one.

## LeaseSpec: what must be true

A task has a status (queued, leased, done, failed, cancelled), the number of attempts started, the **owner** (the
attempt that currently owns it, or 0), a **log** of accepted writes each tagged with its attempt, and the attempt
whose **result** was accepted (0 = none). One operator, `succ`, lists every way a task changes: an attempt is
claimed; the owner writes; the owner's result ends the task as done or as failed (`completed` versus `failed` or `aborted` in `ingestEvents`); the owner loses ownership (expiry); an ownerless
task is requeued, or failed at `MaxAttempts`; a queued or leased task is cancelled. `MaxLog` only keeps TLC's state
space finite.

Theorems: attempts never interleave in a task's log (`attemptsDoNotInterleave`, inside `safe`), a done task has a result and
a task with a result is terminal (`oneResult`; `res` holds one attempt, and `terminalIsFinal` stops a second result), the owner is the latest attempt of a leased task (`ownerIsLatest`),
`terminalIsFinal` (a done, failed or cancelled task never changes) and `nothingAfterResult` (the log never grows
after the result).

## LeaseProtocol and the refinement

Leases carry fencing ids that the code compares only for equality (a counter stands in for the UUID v7; `att`, the
attempt number, is a ghost that only the mapping reads). The network is one grow-only set `msgs`, so delay, reorder
and duplication are free. Workers hold beliefs (`belief`) that may be stale, may crash and forget, and send writes under
any lease they believe they hold. nirvanad's actions are one transaction each: `claim`, `expire` (time is abstract: any
active lease may expire), `sweep`, `cancel`, `deliver`. Each check is a named operator in `LeaseGuards.qnt`.

**Refinement mapping** (`absTask` in `LeaseProtocol.qnt`), per task `t`:

| LeaseSpec field | LeaseProtocol value                                                             |
| --------------- | ------------------------------------------------------------------------------- |
| `st`, `att`     | the tasks table: `st[t]`, `att[t]`                                              |
| `owner`         | the `att` of the lease on `t` that is active (unreleased and unexpired), else 0 |
| `log`           | the `att` of every stored write of `t`, in acceptance order                     |
| `res`           | the `att` of the stored result of `t`, else 0                                   |

`refines` is `always(for every task: LS::moves(abs, next(abs)) or abs is unchanged)`, checked by TLC. Every protocol
step maps to one LeaseSpec step or a stutter: `claim` is a claim; an accepted write is a write; an accepted result, completed or failed, is a
result; `expire` is losing ownership; `sweep` is requeue or fail; `cancel` is cancel (cancelling a cancelled task, and
every rejected or replayed delivery, are stutters). **Nothing failed to map.** Two protocol facts are what make the
mapping work, and both are in the inductive invariant: an unreleased lease is the latest attempt of a leased task, and a
stored write comes from the latest attempt.

## What is proved, what is model-checked

| Check                                                                                                                                 | Method                                                        | Holds for                                                                 |
| ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `indInv` holds in the initial state (`proof-init`)                                                                                    | Apalache, `--max-steps 0`                                     | 1 task, 3 workers, 2 attempts                                             |
| `indInv /\ step => indInv'` (`proof-step`)                                                                                            | Apalache, `--init indInit --max-steps 1`                      | every state satisfying `indInv` at that size, so executions of ANY length |
| The generator covers every state of its size: from an `indInit` state, one step stays in its domains (`proof-closed`, `domainClosed`) | Apalache, `--init indInit --max-steps 1`                      | the pre-states of `proof-step` include every state reachable at that size |
| `indInv => LeaseSpec safety` (`proof-implies`: `abstractSafe`, `oneActiveLease`, `discardsJustified`)                                 | Apalache, `--init indInit --max-steps 0`                      | every state satisfying `indInv` at that size                              |
| `LeaseProtocol` refines `LeaseSpec` (`refines`)                                                                                       | TLC                                                           | 1 task, 2 workers, 2 attempts, 2 expiries, 1 rogue frame (216,758 states) |
| `LeaseSpec` theorems                                                                                                                  | TLC                                                           | 2 tasks, 2 attempts (7,396 states)                                        |
| `everyTaskEnds` (liveness)                                                                                                            | TLC, weak fairness of every honest action, at most 2 expiries | 1 task, 2 workers, 2 attempts (24,302 states)                             |

The induction **proves safety for executions of any length at that size**. It does not prove it for every number of
tasks, workers or attempts: **a TLAPS proof (all sizes) is not done**. Two tasks, or three attempts, did not finish the
induction step in 9 minutes (the SMT problem is the powerset of every lease, session and message at that size).

`indInv` (`LeaseInductive.qnt`) has these conjuncts:

0. Ids are issued one per lease (`nextId = leases + 1`), and `att[task]` is the number of leases of the task.
1. Leases are well formed: id below `nextId`, attempt between 1 and `att[task]`, and unique per id and per (task, attempt).
2. Every lease has exactly one session with the same id, task, worker and attempt, and the other way round.
3. An unreleased lease is the latest attempt of a leased task (claim needs every lease released; sweep, cancel and result release it).
4. A closed session has no active lease.
5. Stored entries: attempt at most the task's latest, equal to their session's attempt, from a message that was sent, stored once, and writes are in attempt order.
6. At most one stored result per task; a done task has one, and a task with one is done or failed.
7. Workers believe and queue results only for leases granted to them.
8. Every message names an existing session, a result has `seq` 0 and a write has `seq` 1 or more, and a worker writing to its own session names its own lease.
9. A rejection to a worker about its own session means its lease is gone.
10. A worker discards a result only when its lease is gone.

**Veil (the new Lean backend) did not prove it for every size**, and not for lack of the invariant. `quint verify
--backend veil` refuses `LeaseProtocol` with "a fold dependency through an uncertified local value is not supported"
(the same error remained after I took every `fold` out of the module, so I did not isolate which construct triggers it; separate probes showed that `size()` of a set whose elements are not known is refused and that a `Set.map` probe did not finish in 100 seconds, and the model uses both to update the lease and session sets). `LeaseSpec` alone loads, but `safeTasks` is not
inductive by itself and the synthesizer stops with "function `tasks_log.listCells` takes an integer argument; model the
index as an ordered sort": the log is a list indexed by integers. Making Veil prove it means re-encoding the model with
relations over uninterpreted sorts, which is a second model; it was left out.

## Action -> code -> guard

| Action                                        | Code                                                                                                                                                           | Guard (operator in `LeaseGuards.qnt`)                                                                                                                                                                                                                                                                     |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claim`                                       | `tasks.ts claim` (insert lease, `attempts + 1`, status `leased`)                                                                                               | `claimCheck`: status `queued` and no unreleased lease of the task (the partial unique index `leases_one_active`, `schema.ts:80`)                                                                                                                                                                          |
| `expire`                                      | the clock passing `leases.expires_at`                                                                                                                          | none: time is abstract, any active lease may expire                                                                                                                                                                                                                                                       |
| `sweep`                                       | `tasks.ts sweep`                                                                                                                                               | `sweepReleases`: the expired lease gets `releasedAt`; the session becomes `interrupted`; requeue below `maxAttempts`, else `failed`; no task-status check, as in the code (an unreleased lease implies a leased task, conjunct 3)                                                                         |
| `cancel`                                      | `tasks.ts cancel`                                                                                                                                              | `cancelCheck`: refuses `done` and `failed`; releases the live lease, session `aborted`                                                                                                                                                                                                                    |
| `deliver`                                     | `sessions.ts ingestEvents` (one transaction)                                                                                                                   | in the code's order: `ownerCheck` (`sessions.ts:79`: session worker and lease id are the sender's), replay acked and nothing written (`:81`, `isStored`), `holderCheck` (`holder.ts holder`: lease by id, same task and worker, `releasedAt`, `expiresAt <= now`), `openCheck` (`:86`: session `running`) |
| accepted result                               | the `term` branch of `ingestEvents`                                                                                                                            | settles session, lease and task in the same transaction                                                                                                                                                                                                                                                   |
| `learn`, `sendWrite`, `produce`, `sendResult` | `workspaced` outbox and transport: a worker sends under any lease it believes it holds, and nothing follows the result (`outbox.ts enqueueIn` throws `closed`) | none: stale sends are allowed on purpose                                                                                                                                                                                                                                                                  |
| `sendRogue`                                   | nothing honest: a buggy or hostile sender naming another worker's session                                                                                      | `ownerCheck`                                                                                                                                                                                                                                                                                              |
| `crash`                                       | daemon crash                                                                                                                                                   | none: the worker forgets what it believes (the queued results stay)                                                                                                                                                                                                                                       |
| `discard`                                     | `lease_lost` / nack / give-up in `workspaced`: the worker drops its queued result (an over-approximation: see Left out)                                        | none: allowed on a nack, or when the worker's clock says the lease ran out (the same abstract time as `expire`)                                                                                                                                                                                           |

## The liveness assumption

`everyTaskEnds` assumes that an eligible worker eventually claims a queued task: claiming is weakly fair for every worker, and
placement and declines are left out. The code can break this: `workspaced` `transport.ts:236` (`onOffer`) declines a task while
the worker still keeps an earlier session of it ("workspace retained by an earlier session on this worker"), so a task whose
attempt ran on the only eligible worker can stay queued. The property is about the lease protocol, not about placement.

## The accepted risk: a queued result can be lost

A result the worker queued whose lease is gone before delivery (disconnected or held up longer than the TTL, or the task
was cancelled) is rejected as stale and the task is redone. Three checks pin it down:

- `discardsJustified` holds (an invariant, and a conjunct of `indInv`): a worker discards a result only when its lease is no longer active (cancel releases it).
- `resultStoredUnlessLeaseGone` holds: under fairness a produced result is eventually stored, or its lease is gone.
- `everyResultStored` **fails**, as documented: with the first two holding, every lost result has lost its lease first.

Non-vacuity: with delivery of results switched off (mutant `results-never-delivered`), `resultStoredUnlessLeaseGone`
fails. With `openCheck` rejecting everything, `discardsJustified` fails. So the properties that hold are not trivial.

## Mutants

`mutants.txt` lists them; the runner copies the folder, replaces one operator of `LeaseGuards.qnt` by the given line,
and runs one check. "Caught" means the check fails; "redundant" means it still holds, because another guard backs
the broken one up. The last column is the induction step on the same mutant (`verify:lease:mutants:induction`).

| Mutant                                           | Guard broken                                | TLC check                     | Result    | Induction step        |
| ------------------------------------------------ | ------------------------------------------- | ----------------------------- | --------- | --------------------- |
| `holder-none`                                    | `holderCheck` accepts anything              | `refines`                     | caught    | caught                |
| `holder-ignores-expiry`                          | `holderCheck` ignores `expiresAt`           | `refines`                     | caught    | holds (see below)     |
| `holder-ignores-released`                        | `holderCheck` ignores `releasedAt`          | `refines` and the invariants  | redundant | caught                |
| `owner-none`                                     | `ownerCheck` accepts anything               | `refines` and the invariants  | redundant | caught (support fact) |
| `open-none`                                      | `openCheck` accepts anything                | `refines` and the invariants  | redundant | holds                 |
| `holder-ignores-released-and-open-none`          | the two redundant guards above, together    | `refines`                     | caught    | caught                |
| `open-always-rejects`                            | `openCheck` rejects everything              | `discardsJustified`           | caught    | caught                |
| `claim-no-unreleased-check`                      | `claimCheck` only tests `queued`            | `everyTaskEnds`               | redundant | holds                 |
| `sweep-no-release`                               | `sweepReleases` leaves the lease unreleased | `everyTaskEnds`               | caught    | caught                |
| `sweep-no-release-and-claim-no-unreleased-check` | both of the two above                       | `everyTaskEnds`               | redundant | caught (support fact) |
| `cancel-no-terminal-check`                       | `cancelCheck` accepts done and failed tasks | `refines`                     | caught    | caught                |
| `results-never-delivered`                        | no result is ever delivered                 | `resultStoredUnlessLeaseGone` | caught    | holds                 |

How to read the redundant ones (the code has them on purpose, as defence in depth):

- `ownerCheck` repeats what `holderCheck` does for the sender (`lease.workerId`); `openCheck` repeats `releasedAt`, because
  every path that closes a session also releases its lease. Removing both of the second pair together is caught.
- `claimCheck`'s no-unreleased-lease test is what `leases_one_active` enforces in the database. In the model an expired lease
  never becomes active again, so claiming over one is harmless for safety. Without `sweepReleases` it is what keeps a task
  from being claimed again, so only liveness notices that `sweep-no-release` alone leaves the task stuck. Removing both makes
  the stuck task claimable again, and the checks hold.
- The induction step is stricter than the reachable states: it fails on `holder-ignores-released`, on `owner-none` (without it a rogue write lands in another worker's session, which breaks the fact that a stored entry comes from its own session's attempt) and on the sweep pair
  because they break a supporting fact (conjunct 3 or 4), not because any reachable state is unsafe. It holds on
  `holder-ignores-expiry` because that mutant breaks a _step_ (a write by a non-owner), which `refines` sees and the state
  invariants cannot.

## Model-based test: the code against the model

Everything above checks the model. Nothing there reads the code, so the model can drift from it. `LeaseMbt.qnt` and
`packages/nirvanad/test/mbt/` close that gap: Quint (`quint run --mbt`, seeded) generates random runs of the protocol,
and a bun test replays each step against nirvanad's real `claim`, `renew`, `cancel`, `sweep`, `openSession` and
`ingestEvents` on a real in-memory SQLite database, with an injected clock (`now`, advanced one tick per step, no
sleeps). The library is `@firfi/quint-connect` 4.0.0; it works with Quint 0.35 and bun as it is.

`mise run verify:lease:mbt`: 300 traces of up to 40 steps, seed 1, about 15 seconds. `MBT_SEED`, `MBT_TRACES` and
`MBT_STEPS` override them (so does `bun test packages/nirvanad/test/mbt` with the same variables, 20 traces by default,
which `mise run test` runs). Without `quint` on PATH the test skips with a warning (it never falls back to `npx`); `mise run verify:lease:mbt` sets `MBT_REQUIRE_QUINT=1`, so there a missing `quint` fails. A run is deterministic for a seed. With 100 traces or more the test also fails if a step
it must reach was never reached (the list `REACHED` in `lease.mbt.test.ts`), so a lucky seed cannot pass quietly.

**What is compared after every step**, in the model's vocabulary (`Proj` in `lease-driver.ts`):

| Model                                   | Real tables                                                                                                                                                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| task status `Leased`                    | `tasks.status` is `leased` or `running`; `running` exactly when the active lease has a session                                                                                                                   |
| `Queued` `Done` `Failed` `Cancelled`    | the same status                                                                                                                                                                                                  |
| `att`                                   | `tasks.attempts`                                                                                                                                                                                                 |
| the unreleased lease of a task, holder  | the lease row with `released_at` null, and its `worker_id`                                                                                                                                                       |
| each lease: task, worker, `released`    | the lease row (`released_at` set or not); `expired` against `expires_at <= clock`, for unreleased ones                                                                                                           |
| each session: `open`                    | `sessions.status` is `running`                                                                                                                                                                                   |
| `stored` writes and results per session | the `events` rows by `seq` and `type`, and a result's `status` (`completed` or `failed`)                                                                                                                         |
| `outcome`, `ack`                        | what the call answered: ok, replay, stale, expired, refused, accept, `nack:stale_lease` or `nack:lease_expired` (the model names the reason, any other fails), and the cursor an accept or replay was acked with |
| session cursor                          | `sessions.last_event_seq`: the events the model stored for the session, the result included                                                                                                                      |

Model lease ids are small integers and real ones are UUID v7: a table built as the run goes maps one to the other and
the test only ever compares for equality. The outcome is how a refused call is checked: a stale write, renew or open
must be refused by the real code (`stale_lease`, `lease_expired`, `bad_state`, `not_queued`), a replay must be
acknowledged and store nothing, and the tables must not move.

**Reading a failure.** The test prints `mbt FAILED: seed S, N traces, at step: <action> <picks> -> real: <what the call
returned>`, then the first difference as `path: model=… real=…` (for example `tasks.t1.status: model="cancelled"
real="failed"`). Rerun with `MBT_SEED=S MBT_TRACES=N`. If the real code is wrong, the step names the function; if the model is wrong, change `LeaseMbt.qnt` and say why.

**How the two simplifications of the model are handled.**

- Claim and session open are two steps (`claimLease`, `openSessionStep`) in `LeaseMbt`, as in the code, so a lease can have no
  session. Opening is refused once the lease is released or expired (`stale`, `expired`), and an open of an open
  session replays. `LeaseProtocol`'s atomic `claim` is not used by the test. Not covered: `openSession`'s other refusals
  (`conflict`, `bad_request`) and a worker that sends events for a session that was never opened (`no_such_session`).
- Discard: the worker is not nirvanad, so `discardStep` calls nothing. The test checks the fact discard relies on
  (`discardsJustified`) against the real tables: the lease it drops is released or expired there. The over-approximation
  itself (a worker discarding where the real one would not) stays outside, since the worker's code is not driven.

**Where `LeaseMbt` differs from `LeaseProtocol`** (everything else is `LeaseProtocol` unchanged):

- `sweepAll` sweeps every expired lease at once, as the real `sweep` does.
- `deliverStep` skips a write that follows a gap in a session's events, and a write numbered like the stored result.
  `ingestEvents` takes a contiguous prefix of one numbering, so these are not accepted there; `LeaseProtocol` accepts
  a write at any `seq`. A result takes the next number when it is first sent. The result counts as one slot, so the original owner's next write after it is delivered, and the real code must refuse it
  (`stale_lease`: the lease is released).
- `expireStep` is the passing of time for one lease. The code has one clock, so the driver sets that lease's `expires_at`
  to the clock reading: the one place the test writes a table itself. Every lease has a huge TTL otherwise.
- `renewStep`, `claimAgain` (a retried claim) and `claimRefused` change nothing in the model; the test checks the
  real code refuses or replays and leaves the tables alone.
- `honestWrite` and `honestResult` are `learn` then `sendWrite`, or `learn`, `produce` then `sendResult`, in one step, so
  random traces reach the deliveries. Two budgets (`MaxRefusals`, `MaxCancels`) keep refused steps from crowding out the rest.
  A sweep of one task at a time, a gap, and more than two tasks or workers are not generated.

**Not covered by the test**: placement (tags, runners, capacity: workers are online with ample slots), `server.ts` and
the sockets, `cursorsFor`, `liveLeasesFor`, event payloads, batches of several events, a gap (the code keeps the
cursor, the model does not generate one), worker code (`workspaced`), concurrency between processes, and the real clock
(a lease expires when the model says so). Like any test it shows the code agrees with the model on the runs it
generated, not on every run. A guard the model records as redundant (`owner-none`, `open-none`) cannot be shown
necessary by it either: dropping the lease-id test of `ingestEvents`, or its `running` test, is not caught, because
`holder` and the single active lease back them up. Dropping its worker test is caught (a stranger's replay is
acknowledged).

## Left out, and why

- **Placement**: tags, runners, worker status and capacity in `claim`. They decide who gets a lease, not what a lease allows.
- **Renewal**: `renew` and `renewAll` (a session with a queued result stops renewing) are folded into abstract time:
  any active lease may expire. The model is therefore pessimistic; it covers every way renewal can fail.
- **Claim replay** (a retried claim by the holder returns the same live lease): a stutter.
- **Event plumbing**: payloads, seq gaps and batches, `cursorsFor`, `liveLeasesFor`, hello and socket frames, the outbox.
  A message stands for one accepted item; the replay check is per message.
- **`running` versus `leased`**: the first open moves a task from `leased` to `running`; both are `leased` here.
- **Session open** (assumption): `claim` creates the lease and its open session in one step, once per lease, and the
  open succeeds. The code claims the lease (`tasks.ts claim`) and opens the session in a separate transaction
  (`sessions.ts openSession`) that can fail. A lease whose open fails is not modelled here (it is left to expire and be swept); `LeaseMbt` splits the two steps and the model-based test drives both.
  Neither `openSession`'s own checks nor the uniqueness of a session per lease are verified; `openCheck` is the open
  flag that `ingestEvents` tests.
- **Discard is an over-approximation** (next to `discard`; the model-based test only checks the lease is gone in the real tables): the model lets a worker drop its queued result on any nack for
  that lease, or when its clock says the lease ran out. The real worker (`transport.ts` `leaseLost`, hello reconciliation)
  only reconnects on a nack and discards after checking the server's cursor and its live leases. Safety results stay
  sound, since the model has more behaviours. The result-loss finding (`everyResultStored` fails) is an upper bound, and
  a counterexample using `discard` may not replay against the worker. Of the mutant counterexamples, `open-always-rejects`
  (a nack on a still-active lease, then discard: this is the over-approximation itself), `sweep-no-release` (discard by
  the clock after expire and sweep) and `results-never-delivered` (discard of an expired lease, with a nack) use it. The
  others (`holder-none`, `holder-ignores-expiry`, `holder-ignores-released-and-open-none`, `cancel-no-terminal-check`)
  do not.
- **Worker loss of queued results on a crash**: `crash` forgets beliefs only.
- **Identity**: the connection's worker id is taken as unforgeable.
- **A worker contradicting itself** (naming its own session with another lease) only hurts itself, so `sendRogue` always
  targets another worker's session.
- **Time**: expiry is nondeterministic, with a bound only for liveness; the worker's give-up clock is the same event as
  `expire`. A worker with a clock that runs ahead of the server's would discard early; that is outside the model.

## Sizes

| Run              | Tasks | Workers | Attempts | Expiries | Rogue | Notes                                                |
| ---------------- | ----- | ------- | -------- | -------- | ----- | ---------------------------------------------------- |
| `Lease` (safety) | 1     | 2       | 2        | 2        | 1     | 216,758 states; crashes 0 (they only forget beliefs) |
| `LeaseLive`      | 1     | 2       | 2        | 2        | 0     | faults finite, so liveness can hold                  |
| `LeaseSpecCheck` | 2     | -       | 2        | -        | -     | log up to 3                                          |
| `LeaseProof`     | 1     | 3       | 2        | -        | -     | 2 tasks or 3 attempts did not finish in 9 minutes    |

TLC runs with a 1200 MB heap (`TLC_HEAP` overrides); Quint's default of 8 GB gets a 2 GB container killed.

## Checked against

Sync commit **0bb58cc** (`main` where `fv-lease` branched): `tasks.ts` (`claim`, `cancel`, `sweep`), `sessions.ts`
(`ingestEvents`), `holder.ts`, and `schema.ts` (`leases_one_active`) were read against the model on this commit; nothing under
`packages/*/src` differs from it on this branch. See `.agents/skills/verify-lease-protocol/SKILL.md` for when to move it.
