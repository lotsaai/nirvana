------------------------------ MODULE Lease ------------------------------
(* Abstract model of nirvana's lease protocol (nirvanad <-> workspaced).    *)
(* Mapping of every action to code: README.md. Each action is ONE atomic    *)
(* step: one SQLite transaction in nirvanad, or one worker decision.        *)
EXTENDS Integers, FiniteSets, TLC

CONSTANTS Workers, Tasks,
          MaxAttempts,  \* sweep(): maxAttempts
          MaxFaults,    \* bound on Disconnect/Crash ("faults stop eventually")
          MaxRogue,     \* writes a sender may make that no honest worker would (see Rogue)
          Timely,       \* TRUE: a lease whose holder is connected and still renewing cannot expire
          Bug           \* "None" or the name of a deliberately broken guard (see README)

VARIABLES
  tst, att,   \* tasks.status (queued|leased|done|failed|cancelled), tasks.attempts
  lease,      \* [id -> [task, w, rel, exp]]: released_at set / expires_at passed. id 0 never used
  nextL,      \* next lease id (a growing counter stands in for UUID v7: equality only)
  sx,         \* SUBSET ids: leases whose session is no longer `running` (interrupted, aborted, settled)
  bel,        \* [Workers -> SUBSET ids]: leases the worker believes it holds (may be stale)
  conn,       \* [Workers -> BOOLEAN]: the worker's writes can reach nirvanad
  net,        \* SET of writes ever sent; never removed: delayed, reordered, duplicated for free
  stor,       \* SUBSET net: writes already stored; delivering one again is a replay (nothing written)
  faults, nrogue,
  \* history, never read by the protocol
  fin,        \* [Tasks -> first terminal status]
  nres,       \* [Tasks -> stored results]
  got,        \* SUBSET ids: leases whose result was stored
  stale,      \* TRUE once a write was stored without a legitimate active lease
  late        \* TRUE once a write was stored after the task's result

vars == <<tst, att, lease, nextL, sx, bel, conn, net, stor, faults, nrogue, fin, nres, got, stale, late>>
Ids == 1..(Cardinality(Tasks) * MaxAttempts)
Term == {"done", "failed", "cancelled"}
Unreleased(l) == lease[l].task # "none" /\ ~lease[l].rel
Active(l) == Unreleased(l) /\ ~lease[l].exp
Fin(T) == [t \in Tasks |-> IF fin[t] # "none" THEN fin[t] ELSE IF T[t] \in Term THEN T[t] ELSE "none"]
HResult(l) == \E m \in net : m.l = l /\ m.kind = "result" /\ m.i = "h"  \* the worker's own result was queued

Init == /\ tst = [t \in Tasks |-> "queued"] /\ att = [t \in Tasks |-> 0]
        /\ lease = [l \in Ids |-> [task |-> "none", w |-> "none", rel |-> FALSE, exp |-> FALSE]]
        /\ nextL = 1 /\ sx = {} /\ bel = [w \in Workers |-> {}] /\ conn = [w \in Workers |-> TRUE]
        /\ net = {} /\ stor = {} /\ faults = 0 /\ nrogue = 0 /\ fin = [t \in Tasks |-> "none"]
        /\ nres = [t \in Tasks |-> 0] /\ got = {} /\ stale = FALSE /\ late = FALSE

\* tasks.ts claim(): one IMMEDIATE tx: task queued, no unreleased lease (partial unique index leases_one_active)
Claim(w, t) ==
  /\ conn[w] /\ nextL <= Cardinality(Tasks) * MaxAttempts
  /\ Bug = "ClaimNoActiveCheck"
     \/ (tst[t] = "queued" /\ (Bug = "SweepNoReleaseNoIndex" \/ \A l \in Ids : ~(Unreleased(l) /\ lease[l].task = t)))
  /\ lease' = [lease EXCEPT ![nextL] = [task |-> t, w |-> w, rel |-> FALSE, exp |-> FALSE]]
  /\ tst' = [tst EXCEPT ![t] = "leased"] /\ att' = [att EXCEPT ![t] = @ + 1]
  /\ bel' = [bel EXCEPT ![w] = @ \cup {nextL}] /\ nextL' = nextL + 1
  /\ fin' = Fin(tst') /\ UNCHANGED <<sx, conn, net, stor, faults, nrogue, nres, got, stale, late>>

\* time passes: expires_at <= now. Not renewed in time. transport.ts renewAll() renews every live session
\* EXCEPT one with a queued result, so under Timely only a connected holder with no result sent is safe.
Expire(l) ==
  /\ Active(l) /\ ~(Timely /\ conn[lease[l].w] /\ l \in bel[lease[l].w] /\ ~HResult(l))
  /\ lease' = [lease EXCEPT ![l].exp = TRUE]
  /\ UNCHANGED <<tst, att, nextL, sx, bel, conn, net, stor, faults, nrogue, fin, nres, got, stale, late>>

\* tasks.ts sweep(): one tx over every dead lease: release it, session interrupted, requeue or fail at maxAttempts
Sweep ==
  LET dead == {l \in Ids : Unreleased(l) /\ lease[l].exp}
      T2 == [t \in Tasks |-> IF \E l \in dead : lease[l].task = t
                             THEN IF att[t] >= MaxAttempts THEN "failed" ELSE "queued" ELSE tst[t]]
  IN /\ dead # {}
     /\ lease' = [l \in Ids |-> IF l \in dead /\ Bug \notin {"SweepNoRelease", "SweepNoReleaseNoIndex"} THEN [lease[l] EXCEPT !.rel = TRUE] ELSE lease[l]]
     /\ sx' = sx \cup dead /\ tst' = T2 /\ fin' = Fin(T2)
     /\ UNCHANGED <<att, nextL, bel, conn, net, stor, faults, nrogue, nres, got, stale, late>>

\* tasks.ts cancel(): release the live lease, session aborted, task cancelled; refused on done/failed
Cancel(t) ==
  /\ tst[t] \notin Term \/ (Bug = "CancelNoTerminalCheck" /\ tst[t] # "cancelled")
  /\ lease' = [l \in Ids |-> IF Unreleased(l) /\ lease[l].task = t THEN [lease[l] EXCEPT !.rel = TRUE] ELSE lease[l]]
  /\ sx' = sx \cup {l \in Ids : Unreleased(l) /\ lease[l].task = t}
  /\ tst' = [tst EXCEPT ![t] = "cancelled"] /\ fin' = Fin(tst')
  /\ UNCHANGED <<att, nextL, bel, conn, net, stor, faults, nrogue, nres, got, stale, late>>

\* workspaced: the worker emits an event, or its one result, under a lease it believes it holds, even a dead one.
\* Nothing is enqueued after the result (outbox.ts enqueueIn: "closed"), so no honest event follows it.
Send(w, l, kind) ==
  /\ l \in bel[w] /\ (kind = "event" => ~HResult(l))
  /\ net' = net \cup {[l |-> l, w |-> w, kind |-> kind, i |-> "h"]}
  /\ UNCHANGED <<tst, att, lease, nextL, sx, bel, conn, stor, faults, nrogue, fin, nres, got, stale, late>>

\* Not a worker behaviour: a write no honest worker makes (any sender, any lease, a fresh item). Only in configs
\* with MaxRogue > 0. It exercises the guards that honest workers never trigger (owner check, writes after the result).
Rogue(w, l, kind) ==
  /\ nrogue < MaxRogue /\ lease[l].task # "none"
  /\ net' = net \cup {[l |-> l, w |-> w, kind |-> kind, i |-> "r"]} /\ nrogue' = nrogue + 1
  /\ UNCHANGED <<tst, att, lease, nextL, sx, bel, conn, stor, faults, fin, nres, got, stale, late>>

\* sessions.ts ingestEvents() (+ openSession) guarded by holder.ts holder(): one tx. The session is the lease's.
\* A replay (already stored; or an honest item at or below the cursor, i.e. after the result) writes nothing.
\* Guards: owner (lease.workerId = sender), released, expired (holder); session status (running).
Deliver(m) ==
  LET l == m.l  t == lease[l].task
      held(k) == /\ Bug = "DeliverNoOwnerCheck" \/ lease[k].w = m.w
                 /\ Bug = "DeliverAfterSettle" \/ ~lease[k].rel
                 /\ Bug = "DeliverIgnoresExpiry" \/ ~lease[k].exp
      holds == IF Bug = "DeliverNoLeaseId"           \* holder() finds the task's active lease, not the one named
               THEN \E k \in Ids : lease[k].task = t /\ ~lease[k].rel /\ held(k) ELSE held(l)
      ok == holds /\ (Bug = "DeliverAfterSettle" \/ l \notin sx)
      legit == lease[l].w = m.w /\ Active(l) /\ tst[t] \notin Term
      T2 == [tst EXCEPT ![t] = "done"]
  IN /\ m \in net /\ m \notin stor /\ ~(m.i = "h" /\ l \in got) /\ conn[m.w] /\ ok
     /\ stor' = stor \cup {m} /\ stale' = (stale \/ ~legit) /\ late' = (late \/ nres[t] > 0)
     /\ IF m.kind = "result"
        THEN /\ lease' = [lease EXCEPT ![l].rel = TRUE] /\ sx' = sx \cup {l} /\ tst' = T2 /\ fin' = Fin(T2)
             /\ nres' = [nres EXCEPT ![t] = @ + 1] /\ got' = got \cup {l}
        ELSE UNCHANGED <<lease, sx, tst, fin, nres, got>>
     /\ UNCHANGED <<att, nextL, bel, conn, net, faults, nrogue>>

\* the worker's socket drops: its writes stop arriving (they stay in net / its outbox)
Disconnect(w) == /\ conn[w] /\ faults < MaxFaults /\ conn' = [conn EXCEPT ![w] = FALSE] /\ faults' = faults + 1
                 /\ UNCHANGED <<tst, att, lease, nextL, sx, bel, net, stor, nrogue, fin, nres, got, stale, late>>
\* daemon crash: also forgets what it believed (in memory); durable writes are already in net
Crash(w) == /\ faults < MaxFaults /\ conn' = [conn EXCEPT ![w] = FALSE] /\ bel' = [bel EXCEPT ![w] = {}] /\ faults' = faults + 1
            /\ UNCHANGED <<tst, att, lease, nextL, sx, net, stor, nrogue, fin, nres, got, stale, late>>
\* reconnect / restart: writes flow again
Restart(w) == /\ ~conn[w] /\ conn' = [conn EXCEPT ![w] = TRUE]
              /\ UNCHANGED <<tst, att, lease, nextL, sx, bel, net, stor, faults, nrogue, fin, nres, got, stale, late>>

Next == \/ Sweep
        \/ \E t \in Tasks : Cancel(t) \/ \E w \in Workers : Claim(w, t)
        \/ \E l \in Ids : Expire(l)
        \/ \E w \in Workers, l \in Ids, k \in {"event", "result"} : Send(w, l, k) \/ Rogue(w, l, k)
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
\* 6 EXPECTED TO FAIL: a result the worker queued is eventually stored, unless its task is cancelled. It is lost
\* when its lease expires before delivery (disconnect, backpressure, crash): rejected as stale, the task is redone.
Cancelled(l) == \E t \in Tasks : lease[l].task = t /\ tst[t] = "cancelled"
(* 6 *) ResultStored == \A l \in Ids : [](HResult(l) => <>(l \in got \/ Cancelled(l)))
\* 6b MUST HOLD: the only way a queued result is lost is that its lease expired (so 6 fails for the documented reason only)
ResultStoredUnlessExpired == \A l \in Ids : [](HResult(l) => <>(l \in got \/ Cancelled(l) \/ lease[l].exp))
Perms == Permutations(Workers) \cup Permutations(Tasks)
=============================================================================
