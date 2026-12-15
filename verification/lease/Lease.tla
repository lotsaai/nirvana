------------------------------ MODULE Lease ------------------------------
(* Abstract model of nirvana's lease protocol (nirvanad <-> workspaced).    *)
(* Mapping of every action to code: README.md. Each action is ONE atomic    *)
(* step: one SQLite transaction in nirvanad, or one worker decision.        *)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Workers, Tasks,
          MaxAttempts,  \* sweep(): maxAttempts
          MaxFaults,    \* bound on Disconnect/Crash ("faults stop eventually")
          Timely,       \* TRUE: a lease its connected, believing holder renews cannot expire
          Bug           \* "None" or the name of a deliberately broken guard (see README)

VARIABLES
  tst, att,   \* tasks.status (queued|leased|done|failed|cancelled), tasks.attempts
  lease,      \* [id -> [task, w, rel, exp]]: released_at set / expires_at passed. id 0 never used
  nextL,      \* next lease id (a growing counter stands in for UUID v7: equality only)
  bel,        \* [Workers -> SUBSET ids]: leases the worker believes it holds (may be stale)
  conn,       \* [Workers -> BOOLEAN]: the worker's writes can reach nirvanad
  net,        \* SET of writes ever sent; never removed: delayed, reordered, duplicated for free
  faults,
  \* history, never read by the protocol
  fin,        \* [Tasks -> first terminal status]
  nres,       \* [Tasks -> stored results]
  got,        \* SUBSET ids: leases whose result was stored
  stale,      \* TRUE once a write was stored without a legitimate active lease
  late        \* TRUE once a write was stored after the task's result

vars == <<tst, att, lease, nextL, bel, conn, net, faults, fin, nres, got, stale, late>>
Ids == 1..(Cardinality(Tasks) * MaxAttempts)
Term == {"done", "failed", "cancelled"}
Unreleased(l) == lease[l].task # "none" /\ ~lease[l].rel
Active(l) == Unreleased(l) /\ ~lease[l].exp
Fin(T) == [t \in Tasks |-> IF fin[t] # "none" THEN fin[t] ELSE IF T[t] \in Term THEN T[t] ELSE "none"]

Init == /\ tst = [t \in Tasks |-> "queued"] /\ att = [t \in Tasks |-> 0]
        /\ lease = [l \in Ids |-> [task |-> "none", w |-> "none", rel |-> FALSE, exp |-> FALSE]]
        /\ nextL = 1 /\ bel = [w \in Workers |-> {}] /\ conn = [w \in Workers |-> TRUE]
        /\ net = {} /\ faults = 0 /\ fin = [t \in Tasks |-> "none"] /\ nres = [t \in Tasks |-> 0]
        /\ got = {} /\ stale = FALSE /\ late = FALSE

\* tasks.ts claim(): one IMMEDIATE tx: task queued, no unreleased lease (partial unique index leases_one_active)
Claim(w, t) ==
  /\ conn[w] /\ nextL <= Cardinality(Tasks) * MaxAttempts
  /\ Bug = "ClaimNoActiveCheck"
     \/ (tst[t] = "queued" /\ (Bug = "SweepNoReleaseNoIndex" \/ \A l \in Ids : ~(Unreleased(l) /\ lease[l].task = t)))
  /\ lease' = [lease EXCEPT ![nextL] = [task |-> t, w |-> w, rel |-> FALSE, exp |-> FALSE]]
  /\ tst' = [tst EXCEPT ![t] = "leased"] /\ att' = [att EXCEPT ![t] = @ + 1]
  /\ bel' = [bel EXCEPT ![w] = @ \cup {nextL}] /\ nextL' = nextL + 1
  /\ fin' = Fin(tst') /\ UNCHANGED <<conn, net, faults, nres, got, stale, late>>

\* time passes: expires_at <= now. Not renewed in time; under Timely only if nobody is renewing it
Expire(l) ==
  /\ Active(l) /\ ~(Timely /\ conn[lease[l].w] /\ l \in bel[lease[l].w])
  /\ lease' = [lease EXCEPT ![l].exp = TRUE]
  /\ UNCHANGED <<tst, att, nextL, bel, conn, net, faults, fin, nres, got, stale, late>>

\* tasks.ts sweep(): one tx over every dead lease: release it, session interrupted, requeue or fail at maxAttempts
Sweep ==
  LET dead == {l \in Ids : Unreleased(l) /\ lease[l].exp}
      T2 == [t \in Tasks |-> IF \E l \in dead : lease[l].task = t
                             THEN IF att[t] >= MaxAttempts THEN "failed" ELSE "queued" ELSE tst[t]]
  IN /\ dead # {}
     /\ lease' = [l \in Ids |-> IF l \in dead /\ Bug \notin {"SweepNoRelease", "SweepNoReleaseNoIndex"} THEN [lease[l] EXCEPT !.rel = TRUE] ELSE lease[l]]
     /\ tst' = T2 /\ fin' = Fin(T2)
     /\ UNCHANGED <<att, nextL, bel, conn, net, faults, nres, got, stale, late>>

\* tasks.ts cancel(): release the live lease, task cancelled; refused on done/failed
Cancel(t) ==
  /\ tst[t] \notin Term \/ (Bug = "CancelNoTerminalCheck" /\ tst[t] # "cancelled")
  /\ lease' = [l \in Ids |-> IF Unreleased(l) /\ lease[l].task = t THEN [lease[l] EXCEPT !.rel = TRUE] ELSE lease[l]]
  /\ tst' = [tst EXCEPT ![t] = "cancelled"] /\ fin' = Fin(tst')
  /\ UNCHANGED <<att, nextL, bel, conn, net, faults, nres, got, stale, late>>

\* workspaced: the worker emits an event or the (single) result under a lease it believes it holds, even a dead one
Send(w, l, kind) ==
  /\ l \in bel[w]
  /\ net' = net \cup {[l |-> l, task |-> lease[l].task, w |-> w, kind |-> kind]}
  /\ UNCHANGED <<tst, att, lease, nextL, bel, conn, faults, fin, nres, got, stale, late>>

\* sessions.ts ingestEvents() (+ openSession) guarded by holder.ts holder(): one tx.
\* A result settles session, lease and task. The guards are listed in README.
Deliver(m) ==
  LET l == m.l
      same == lease[l].task = m.task /\ lease[l].w = m.w          \* holder(): this lease, this task, this worker
      ok == IF Bug = "DeliverNoLeaseId"
            THEN \E k \in Ids : Active(k) /\ lease[k].task = m.task \* any active lease of the task will do
            ELSE /\ same
                 /\ ~lease[l].exp \/ Bug = "DeliverIgnoresExpiry"   \* holder(): expiresAt <= now
                 /\ (~lease[l].rel /\ tst[m.task] \notin Term) \/ Bug = "DeliverAfterSettle" \* releasedAt, session status
      legit == same /\ Active(l) /\ tst[m.task] \notin Term
      T2 == [tst EXCEPT ![m.task] = "done"]
  IN /\ m \in net /\ conn[m.w] /\ ok
     /\ stale' = (stale \/ ~legit) /\ late' = (late \/ nres[m.task] > 0)
     /\ IF m.kind = "result"
        THEN /\ lease' = [lease EXCEPT ![l].rel = TRUE] /\ tst' = T2 /\ fin' = Fin(T2)
             /\ nres' = [nres EXCEPT ![m.task] = @ + 1] /\ got' = got \cup {l}
        ELSE UNCHANGED <<lease, tst, fin, nres, got>>
     /\ UNCHANGED <<att, nextL, bel, conn, net, faults>>

\* the worker's socket drops: its writes stop arriving (they stay in net / its outbox)
Disconnect(w) == /\ conn[w] /\ faults < MaxFaults /\ conn' = [conn EXCEPT ![w] = FALSE] /\ faults' = faults + 1
                 /\ UNCHANGED <<tst, att, lease, nextL, bel, net, fin, nres, got, stale, late>>
\* daemon crash: also forgets what it believed (in memory); durable writes are already in net
Crash(w) == /\ faults < MaxFaults /\ conn' = [conn EXCEPT ![w] = FALSE] /\ bel' = [bel EXCEPT ![w] = {}] /\ faults' = faults + 1
            /\ UNCHANGED <<tst, att, lease, nextL, net, fin, nres, got, stale, late>>
\* reconnect / restart: writes flow again
Restart(w) == /\ ~conn[w] /\ conn' = [conn EXCEPT ![w] = TRUE]
              /\ UNCHANGED <<tst, att, lease, nextL, bel, net, faults, fin, nres, got, stale, late>>

Next == \/ Sweep
        \/ \E t \in Tasks : Cancel(t) \/ \E w \in Workers : Claim(w, t)
        \/ \E l \in Ids : Expire(l)
        \/ \E w \in Workers, l \in Ids, k \in {"event", "result"} : Send(w, l, k)
        \/ \E m \in net : Deliver(m)
        \/ \E w \in Workers : Disconnect(w) \/ Crash(w) \/ Restart(w)

Safe == Init /\ [][Next]_vars
\* Fairness (liveness only): everything the system does on its own keeps happening; faults are the
\* only thing that may stop, and MaxFaults bounds them ("the worker stays up eventually").
Fair == /\ WF_vars(Sweep)
        /\ \A w \in Workers, t \in Tasks : WF_vars(Claim(w, t)) /\ WF_vars(Restart(w))
        /\ \A l \in Ids : WF_vars(Expire(l))
        /\ \A w \in Workers, l \in Ids : WF_vars(Send(w, l, "result"))
        /\ \A l \in Ids : WF_vars(\E m \in net : m.l = l /\ m.kind = "result" /\ Deliver(m))
Live == Safe /\ Fair

(* 1 *) OneActiveLease == \A t \in Tasks : Cardinality({l \in Ids : Unreleased(l) /\ lease[l].task = t}) <= 1
(* 2 *) NoStaleWrite == ~stale
(* 3 *) TerminalIsFinal == \A t \in Tasks : fin[t] # "none" => tst[t] = fin[t]
(* 4 *) OneResult == ~late /\ \A t \in Tasks : nres[t] <= 1
(* 5 *) EveryTaskEnds == \A t \in Tasks : <>(tst[t] \in Term)
ResultSent(l) == \E m \in net : m.l = l /\ m.kind = "result"
(* 6 *) \* expected to FAIL: a produced result is eventually stored, unless its task is cancelled
ResultStored == \A l \in Ids : [](ResultSent(l) =>
                  <>(l \in got \/ \E t \in Tasks : lease[l].task = t /\ tst[t] = "cancelled"))
Perms == Permutations(Workers) \cup Permutations(Tasks)
=============================================================================
