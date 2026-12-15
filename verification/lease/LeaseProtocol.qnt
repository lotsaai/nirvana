// The lease protocol between nirvanad (control plane) and workspaced (workers), one transaction per action.
// Leases carry fencing ids, compared for equality only (a counter stands in for the UUID v7); `att` is a ghost that
// only the refinement mapping reads. The network is one grow-only set of messages, so delay, reorder and
// duplication are free. Workers hold beliefs that may be stale. Each check the code makes is a named guard (LeaseGuards.qnt).
module LeaseProtocol {
  import LeaseTypes.* from "./LeaseTypes"
  import LeaseGuards.* from "./LeaseGuards"
  const Tasks: Set[str]
  const Workers: Set[str]
  const MaxAttempts: int
  const MaxWrites: int     // write sequence numbers per lease: 1..MaxWrites
  const MaxExpiries: int   // time is abstract: how many leases may expire. The liveness runs bound it
  const MaxCrashes: int
  const MaxRogue: int      // messages whose session id and lease id disagree (a buggy or hostile worker)
  const ResultsDelivered: bool  // false only in the non-vacuity mutant

  import LeaseSpec(Tasks = Tasks, MaxAttempts = MaxAttempts, MaxLog = MaxAttempts * MaxWrites) as LS from "./LeaseSpec"
  var w: World

  def leasesOf(t: str): Set[Lease] = w.leases.filter(l => l.task == t)
  def sessionOf(id: int): Set[Session] = w.sessions.filter(s => s.id == id)
  def isStored(m: Msg): bool = w.stored.indices().exists(i => w.stored.nth(i).sid == m.sid and w.stored.nth(i).seq == m.seq and w.stored.nth(i).kind == m.kind)
  def resultStored(id: int): bool = w.stored.indices().exists(i => w.stored.nth(i).sid == id and w.stored.nth(i).kind == ResultK)

  action init = w' = {
    st: Tasks.mapBy(t => Queued), att: Tasks.mapBy(t => 0), leases: Set(), sessions: Set(), nextId: 1,
    stored: List(), msgs: Set(), nacks: Set(), belief: Workers.mapBy(x => Set()), pending: Workers.mapBy(x => Set()),
    discarded: Set(), expiries: 0, crashes: 0, rogue: 0 }

  // nirvanad
  // Assumption: the lease and its session open in one step, once per lease, and the open succeeds. The code claims
  // the lease (tasks.ts claim) and opens the session in a separate transaction (sessions.ts openSession) that can
  // fail; a lease whose open fails is not modelled (it would be left to expire and be swept).
  action claim(t: str, x: str): bool = all {
    claimCheck(w.st.get(t), leasesOf(t)), w.att.get(t) < MaxAttempts,
    w' = { ...w, st: w.st.set(t, Leased), att: w.att.set(t, w.att.get(t) + 1), nextId: w.nextId + 1,
      leases: w.leases.union(Set({ id: w.nextId, task: t, worker: x, att: w.att.get(t) + 1, released: false, expired: false })),
      sessions: w.sessions.union(Set({ id: w.nextId, task: t, worker: x, lease: w.nextId, att: w.att.get(t) + 1, open: true })) } }
  action expire(l: Lease): bool = all {
    l.active(), w.expiries < MaxExpiries,
    w' = { ...w, expiries: w.expiries + 1, leases: w.leases.map(k => if (k.id == l.id) { ...k, expired: true } else k) } }
  action sweep(l: Lease): bool = all {
    l.released == false, l.expired,   // tasks.ts sweep has no task-status check
    w' = { ...w, st: w.st.set(l.task, if (w.att.get(l.task) >= MaxAttempts) Failed else Queued),
      leases: w.leases.map(k => if (k.id == l.id) sweepReleases(k) else k),
      sessions: w.sessions.map(s => if (s.lease == l.id) { ...s, open: false } else s) } }
  action cancel(t: str): bool = all {
    cancelCheck(w.st.get(t)),
    w' = { ...w, st: w.st.set(t, Cancelled),
      leases: w.leases.map(k => if (k.task == t) { ...k, released: true } else k),
      sessions: w.sessions.map(s => if (s.task == t) { ...s, open: false } else s) } }
  // The order of sessions.ts ingestEvents: the session must be the sender's (owner), a replay is acked and writes
  // nothing, then the lease must be held (holder.ts) and the session still running.
  action deliver(m: Msg): bool = all {
    ResultsDelivered or m.kind == WriteK, w.msgs.contains(m), sessionOf(m.sid).size() > 0,
    nondet s = sessionOf(m.sid).oneOf()
    if (not(ownerCheck(s, m))) reject(m)
    else if (isStored(m)) w' = w
    else if (w.leases.exists(l => l.id == m.lease and holderCheck(l, m, s)) and openCheck(s)) accept(m, s)
    else reject(m) }
  action reject(m: Msg): bool = w' = { ...w, nacks: w.nacks.union(Set({ to: m.from, lease: m.sid })) }
  action accept(m: Msg, s: Session): bool = {
    val e = { task: s.task, att: s.att, sid: m.sid, seq: m.seq, kind: m.kind, ok: m.ok }
    if (m.kind == WriteK) w' = { ...w, stored: w.stored.append(e) }
    else w' = { ...w, stored: w.stored.append(e), st: w.st.set(s.task, if (m.ok) Done else Failed),
      leases: w.leases.map(l => if (l.id == s.lease) { ...l, released: true } else l),
      sessions: w.sessions.map(z => if (z.id == s.id) { ...z, open: false } else z) } }

  // workers
  action learn(x: str, l: Lease): bool = all { l.worker == x, w' = { ...w, belief: w.belief.set(x, w.belief.get(x).union(Set(l.id))) } }
  action crash(x: str): bool = all { w.crashes < MaxCrashes, w' = { ...w, crashes: w.crashes + 1, belief: w.belief.set(x, Set()) } }
  action sendWrite(x: str, id: int, n: int): bool = all {
    w.belief.get(x).contains(id), n >= 1, n <= MaxWrites,
    w' = { ...w, msgs: w.msgs.union(Set({ kind: WriteK, sid: id, lease: id, from: x, seq: n, ok: true })) } }
  action produce(x: str, id: int): bool = all {
    w.belief.get(x).contains(id), not(w.pending.get(x).contains(id)),
    w' = { ...w, pending: w.pending.set(x, w.pending.get(x).union(Set(id))) } }
  // the worker sends one result per lease, completed or failed (the status of the result payload)
  action sendResult(x: str, id: int, ok: bool): bool = all {
    w.pending.get(x).contains(id), not(w.msgs.exists(m => m.kind == ResultK and m.sid == id)),
    w' = { ...w, msgs: w.msgs.union(Set({ kind: ResultK, sid: id, lease: id, from: x, seq: 0, ok: ok })) } }
  action sendRogue(x: str, sid: int, id: int): bool = all {
    w.rogue < MaxRogue, sessionOf(sid).exists(s => s.worker != x),   // a worker that contradicts itself only hurts itself, so rogue frames target another worker's session
    w' = { ...w, rogue: w.rogue + 1, msgs: w.msgs.union(Set({ kind: WriteK, sid: sid, lease: id, from: x, seq: 1, ok: true })) } }
  // The worker drops its queued result: the server said the lease is lost (a nack), or the worker's own clock
  // says the lease ran out (the same abstract time as `expire`).
  // Over-approximation: the real worker (workspaced transport.ts `leaseLost`, and the hello reconciliation) only
  // reconnects on a nack, and discards after comparing the server's cursor and its live leases. The model lets it
  // discard on any nack or expiry. Safety results stay sound (more behaviours); the result-loss finding is an upper
  // bound, and a counterexample that uses `discard` may not replay against the worker.
  action discard(x: str, id: int): bool = all {
    w.pending.get(x).contains(id), not(w.discarded.contains({ to: x, lease: id })),
    or { w.nacks.contains({ to: x, lease: id }), w.leases.exists(l => l.id == id and l.expired) },
    w' = { ...w, discarded: w.discarded.union(Set({ to: x, lease: id })) } }

  action stutter = w' = w
  action stepClaim = { nondet t = Tasks.oneOf()
    nondet x = Workers.oneOf()
    claim(t, x) }
  action stepExpire = { nondet l = w.leases.oneOf()
    expire(l) }
  action stepSweep = { nondet l = w.leases.oneOf()
    sweep(l) }
  action stepCancel = { nondet t = Tasks.oneOf()
    cancel(t) }
  action stepDeliver = { nondet m = w.msgs.oneOf()
    deliver(m) }
  action stepLearn = { nondet x = Workers.oneOf()
    nondet l = w.leases.oneOf()
    learn(x, l) }
  action stepCrash = { nondet x = Workers.oneOf()
    crash(x) }
  action stepWrite = { nondet x = Workers.oneOf()
    nondet l = w.leases.oneOf()
    nondet n = 1.to(MaxWrites).oneOf()
    sendWrite(x, l.id, n) }
  action stepProduce = { nondet x = Workers.oneOf()
    nondet l = w.leases.oneOf()
    produce(x, l.id) }
  action stepSendResult = { nondet x = Workers.oneOf()
    nondet l = w.leases.oneOf()
    nondet ok = Set(true, false).oneOf()
    sendResult(x, l.id, ok) }
  action stepDiscard = { nondet x = Workers.oneOf()
    nondet l = w.leases.oneOf()
    discard(x, l.id) }
  action stepRogue = { nondet x = Workers.oneOf()
    nondet a = w.sessions.oneOf()
    nondet b = w.leases.oneOf()
    sendRogue(x, a.id, b.id) }
  action step: bool = any { stepClaim, stepExpire, stepSweep, stepCancel, stepDeliver, stepLearn, stepCrash, stepWrite,
    stepProduce, stepSendResult, stepDiscard, stepRogue, stutter }

  // The refinement mapping to LeaseSpec: the owner of a task is the attempt whose lease on it is active.
  pure def total(xs: Set[int]): int = xs.fold(0, (a, b) => a + b)
  pure def absTask(x: World, t: str): LS::T = {
    st: x.st.get(t), att: x.att.get(t),
    owner: total(x.leases.filter(l => l.task == t and active(l)).map(l => l.att)),
    log: x.stored.select(e => e.task == t and e.kind == WriteK).foldl(List(), (acc, e) => acc.append(e.att)),
    res: total(x.stored.select(e => e.task == t and e.kind == ResultK).foldl(Set(), (acc, e) => acc.union(Set(e.att)))) }
  pure def absSafe(x: World): bool = Tasks.forall(t => LS::safe(absTask(x, t)))
  val abs: str -> LS::T = Tasks.mapBy(t => absTask(w, t))
  // @temporal
  temporal refines = always(Tasks.forall(t => LS::moves(abs.get(t), next(abs).get(t)) or next(abs).get(t) == abs.get(t)).orKeep(w))
  // @invariant
  val abstractSafe = absSafe(w)
  // @invariant
  val oneActiveLease = Tasks.forall(t => leasesOf(t).filter(l => active(l)).size() <= 1)
  // @invariant
  val discardsJustified = w.discarded.forall(d => w.leases.exists(l => l.id == d.lease and not(active(l))))

  // Liveness, under weak fairness of every honest action. Faults are finite (MaxExpiries, MaxCrashes, MaxRogue).
  temporal fair = and { stepClaim.weakFair(Set(w)), stepSweep.weakFair(Set(w)), stepDeliver.weakFair(Set(w)), stepLearn.weakFair(Set(w)),
    stepWrite.weakFair(Set(w)), stepProduce.weakFair(Set(w)), stepSendResult.weakFair(Set(w)), stepDiscard.weakFair(Set(w)) }
  // ASSUMPTION: `stepClaim` is weakly fair for every worker, i.e. an eligible worker eventually claims a queued task. Placement
  // is not modelled. In the code a worker declines a task while it keeps an earlier session of it
  // (workspaced transport.ts:236, onOffer: "workspace retained by an earlier session on this worker"), so with no other eligible
  // worker a requeued task can stay queued and everyTaskEnds would not hold for the real system.
  def ended: bool = Tasks.forall(t => LS::terminal(abs.get(t)))
  // @temporal
  temporal everyTaskEnds = fair.implies(eventually(ended))
  def produced(x: str, id: int): bool = w.pending.get(x).contains(id)
  def stored(id: int): bool = resultStored(id)
  def leaseGone(id: int): bool = w.leases.exists(l => l.id == id and not(active(l)))
  def leaseIds: Set[int] = 1.to(MaxAttempts * Tasks.size())
  // A result a worker produced is stored, unless its lease is gone: the accepted risk.
  // @temporal
  temporal resultStoredUnlessLeaseGone = fair.implies(always(Workers.forall(x => leaseIds.forall(id => produced(x, id) implies eventually(stored(id) or leaseGone(id))))))
  // @temporal
  temporal everyResultStored = fair.implies(always(Workers.forall(x => leaseIds.forall(id => produced(x, id) implies eventually(stored(id))))))
}
