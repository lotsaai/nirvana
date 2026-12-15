// The lease protocol as the model-based test drives it: LeaseProtocol's actions, with the picks the driver needs, at a
// size a simulator can run. Each action sets `meta.outcome`, what the real code must answer, so the driver checks refusals as
// well as state. Nothing in the proven modules changes; this module only adds the following restrictions and additions.
//   - The lease and its session open in two steps (`claimLease`, `openSessionStep`), as in the code (the atomic `claim`
//     of LeaseProtocol is not used here). Opening fails once the lease is released or expired.
//   - `sweepAll` sweeps every expired lease at once, as tasks.ts `sweep` does (LeaseProtocol sweeps one lease at a time).
//   - `deliverStep` delivers only what the code orders the same way. ingestEvents takes a contiguous prefix of one
//     numbering (writes and the result share it, the result being one slot), so a write ahead of a gap, and a write
//     numbered like the stored result, are never delivered (LeaseProtocol accepts a write at any seq; the code does not).
//     A write numbered after the result is delivered: it must be refused. Every other delivery is LeaseProtocol's
//     `deliver`, unchanged. The step also says the reason of a refusal and the cursor the code must ack.
//   - `renewStep` (a renew changes no model state while the lease is active, and is refused when it is not),
//     `claimAgain` and `claimRefused` (the code's retried and refused claims) are no-ops of the model.
module LeaseMbt {
  import LeaseTypes.* from "./LeaseTypes"
  import LeaseGuards.* from "./LeaseGuards"
  import LeaseProtocol(Tasks = Set("t1", "t2"), Workers = Set("w1", "w2"), MaxAttempts = 2, MaxWrites = 2,
    MaxExpiries = 4, MaxCrashes = 1, MaxRogue = 2, ResultsDelivered = true).* from "./LeaseProtocol"
  // What the real code must answer to this step (`outcome`), and two budgets that keep a random trace on productive
  // steps: refused steps (stale writes, renews and opens, refused claims and cancels) and cancels are always enabled, so
  // without a budget they would crowd out the rest. Like MaxExpiries they only bound the runs.
  pure val MaxRefusals = 6
  pure val MaxCancels = 1
  // `ack` is the cursor an accepted or replayed delivery must return, -1 otherwise.
  var meta: { outcome: str, refusals: int, cancels: int, ack: int }
  action sayAck(o: str, refused: bool, cancelled: bool, ack: int): bool = meta' = { outcome: o, ack: ack,
    refusals: meta.refusals + (if (refused) 1 else 0), cancels: meta.cancels + (if (cancelled) 1 else 0) }
  action say(o: str, refused: bool, cancelled: bool): bool = sayAck(o, refused, cancelled, -1)
  def mayRefuse: bool = meta.refusals < MaxRefusals

  // the cursor ingestEvents keeps: every event stored in the session, writes and result alike
  def cursor(sid: int): int = w.stored.select(e => e.sid == sid).length()
  def deliverable(m: Msg): bool = or {
    m.kind == ResultK, isStored(m), m.seq == cursor(m.sid) + 1,
    sessionOf(m.sid).forall(s => not(ownerCheck(s, m))) }
  // "accept", "replay", or "nack:<reason>" with the reason the code gives, in the order of ingestEvents and holder
  def deliverOutcome(m: Msg): str = {
    val ss = sessionOf(m.sid)
    if (ss.exists(s => not(ownerCheck(s, m)))) "nack:stale_lease"
    else if (isStored(m)) "replay"
    else if (ss.exists(s => w.leases.exists(l => l.id == m.lease and holderCheck(l, m, s)) and openCheck(s))) "accept"
    else if (ss.exists(s => w.leases.exists(l => l.id == m.lease and l.task == s.task and l.worker == m.from and not(l.released) and l.expired))) "nack:lease_expired"
    else "nack:stale_lease" }
  def deliverAck(m: Msg): int = {
    val o = deliverOutcome(m)
    if (o == "accept") cursor(m.sid) + 1 else if (o == "replay") cursor(m.sid) else -1 }
  def leaseState(l: Lease): str = if (active(l)) "ok" else if (l.released) "stale" else "expired"
  def unreleasedOf(t: str, x: str): Set[Lease] = leasesOf(t).filter(l => l.worker == x and not(l.released))

  action mbtInit = all { init, meta' = { outcome: "init", refusals: 0, cancels: 0, ack: -1 } }
  action claimLease = {
    nondet t = Tasks.oneOf()
    nondet x = Workers.oneOf()
    all { claimCheck(w.st.get(t), leasesOf(t)), w.att.get(t) < MaxAttempts, say("ok", false, false),
      w' = { ...w, st: w.st.set(t, Leased), att: w.att.set(t, w.att.get(t) + 1), nextId: w.nextId + 1,
        leases: w.leases.union(Set({ id: w.nextId, task: t, worker: x, att: w.att.get(t) + 1, released: false, expired: false })) } } }
  action claimAgain = {
    nondet t = Tasks.oneOf()
    nondet x = Workers.oneOf()
    all { w.st.get(t) == Leased, unreleasedOf(t, x).size() > 0, w' = w,
      say(if (unreleasedOf(t, x).exists(l => l.expired)) "expired" else "replay", false, false) } }
  action claimRefused = {
    nondet t = Tasks.oneOf()
    nondet x = Workers.oneOf()
    all { not(claimCheck(w.st.get(t), leasesOf(t))), not(w.st.get(t) == Leased and unreleasedOf(t, x).size() > 0), mayRefuse, w' = w, say("refused", true, false) } }
  action openSessionStep = {
    nondet l = w.leases.oneOf()
    val o = if (active(l)) (if (sessionOf(l.id).size() > 0) "replay" else "ok") else leaseState(l)
    all { o == "ok" or o == "replay" or mayRefuse, say(o, o != "ok" and o != "replay", false),
      w' = if (active(l) and sessionOf(l.id).size() == 0)
        { ...w, sessions: w.sessions.union(Set({ id: l.id, task: l.task, worker: l.worker, lease: l.id, att: l.att, open: true })) }
        else w } }
  action renewStep = {
    nondet l = w.leases.oneOf()
    all { leaseState(l) == "ok" or mayRefuse, say(leaseState(l), leaseState(l) != "ok", false), w' = w } }
  action expireStep = {
    nondet l = w.leases.oneOf()
    all { say("ok", false, false), expire(l) } }
  action sweepAll = {
    val due = w.leases.filter(l => not(l.released) and l.expired)
    all { due.size() > 0, say("ok", false, false),
      w' = { ...w,
        st: Tasks.mapBy(t => if (due.exists(l => l.task == t)) (if (w.att.get(t) >= MaxAttempts) Failed else Queued) else w.st.get(t)),
        leases: w.leases.map(k => if (due.exists(l => l.id == k.id)) sweepReleases(k) else k),
        sessions: w.sessions.map(s => if (due.exists(l => l.id == s.lease)) { ...s, open: false } else s) } } }
  action cancelStep = {
    nondet t = Tasks.oneOf()
    if (cancelCheck(w.st.get(t))) all { meta.cancels < MaxCancels, say("ok", false, true), cancel(t) }
    else all { mayRefuse, say("refused", true, false), w' = w } }
  action deliverStep = {
    nondet m = w.msgs.oneOf()
    all { deliverable(m), deliverAck(m) >= 0 or mayRefuse,
      sayAck(deliverOutcome(m), deliverAck(m) < 0, false, deliverAck(m)), deliver(m) } }
  // worker side: nothing for nirvanad to run, the state check proves the real tables do not move
  action workerStep = all { say("ok", false, false), any { stepLearn, stepCrash, stepWrite, stepProduce, stepSendResult, stepRogue } }
  // A worker learns its lease and sends under it in one step: `learn` then `sendWrite`, or `learn`, `produce` then
  // `sendResult`, of LeaseProtocol, back to back (the same updates, written out because `then` aborts a trace when a
  // guard in the middle is false). Random traces would rarely line those steps up, and the deliveries are what the test is for.
  def learned(l: Lease): str -> Set[int] = w.belief.set(l.worker, w.belief.get(l.worker).union(Set(l.id)))
  action honestWrite = {
    nondet l = w.leases.oneOf()
    nondet n = 1.to(MaxWrites).oneOf()
    all { say("ok", false, false),
      w' = { ...w, belief: learned(l), msgs: w.msgs.union(Set({ kind: WriteK, sid: l.id, lease: l.id, from: l.worker, seq: n, ok: true })) } } }
  action honestResult = {
    nondet l = w.leases.oneOf()
    nondet ok = Set(true, false).oneOf()
    all { not(w.msgs.exists(m => m.kind == ResultK and m.sid == l.id)), say("ok", false, false),
      w' = { ...w, belief: learned(l), pending: w.pending.set(l.worker, w.pending.get(l.worker).union(Set(l.id))),
        msgs: w.msgs.union(Set({ kind: ResultK, sid: l.id, lease: l.id, from: l.worker, seq: 0, ok: ok })) } } }
  // the over-approximated discard (see LeaseProtocol): the driver checks the lease is really gone in the real tables
  action discardStep = {
    nondet x = Workers.oneOf()
    nondet l = w.leases.oneOf()
    all { say("ok", false, false), discard(x, l.id) } }

  action mbtStep = any { claimLease, claimAgain, claimRefused, openSessionStep, renewStep, expireStep, sweepAll, cancelStep,
    deliverStep, deliverStep, deliverStep, honestWrite, honestResult, workerStep, discardStep }
}
