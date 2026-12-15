// The induction check at 3 workers, 1 task, 2 attempts (2 tasks or 3 attempts did not finish in 9 minutes). indInit picks an arbitrary world from bounded domains and keeps it
// only if indInv holds there. One step of `step` from it must land in indInv again (`--init indInit --invariant inductive --max-steps 1`).
// `--init init --invariant inductive --max-steps 0` checks that init satisfies it.
module LeaseProof {
  import LeaseProtocol(Tasks = Set("t1"), Workers = Set("w1", "w2", "w3"), MaxAttempts = 2, MaxWrites = 1, MaxExpiries = 2,
    MaxCrashes = 1, MaxRogue = 1, ResultsDelivered = true).* from "./LeaseProtocol"
  import LeaseTypes.* from "./LeaseTypes"
  import LeaseInductive.* from "./LeaseInductive"
  pure val ids = 1.to(MaxAttempts * Tasks.size())   // every lease id a run can issue: nextId never passes MaxAttempts * |Tasks| + 1
  pure val storedMax = 3                             // one result plus one write per lease (MaxWrites = 1, two leases)
  pure val statuses = Set(Queued, Leased, Done, Failed, Cancelled)
  pure val kinds = Set(WriteK, ResultK)
  pure val bools = Set(true, false)
  pure val leaseU: Set[Lease] = ids.map(i => Tasks.map(t => Workers.map(x => 1.to(MaxAttempts).map(a => bools.map(r => bools.map(e =>
    { id: i, task: t, worker: x, att: a, released: r, expired: e })))))).flatten().flatten().flatten().flatten().flatten()
  pure val sessionU: Set[Session] = ids.map(i => Tasks.map(t => Workers.map(x => 1.to(MaxAttempts).map(a => bools.map(o =>
    { id: i, task: t, worker: x, lease: i, att: a, open: o}))))).flatten().flatten().flatten().flatten()
  pure val msgU: Set[Msg] = kinds.map(k => ids.map(s => ids.map(l => Workers.map(x => 0.to(MaxWrites).map(n => bools.map(o => { kind: k, sid: s, lease: l, from: x, seq: n, ok: o })))))).flatten().flatten().flatten().flatten().flatten()
  pure val nackU: Set[Nack] = Workers.map(x => ids.map(l => { to: x, lease: l })).flatten()
  pure val storedU: Set[Stored] = Tasks.map(t => 1.to(MaxAttempts).map(a => ids.map(s => 0.to(MaxWrites).map(n => kinds.map(k => bools.map(o => { task: t, att: a, sid: s, seq: n, kind: k, ok: o })))))).flatten().flatten().flatten().flatten().flatten()
  action indInit = {
    nondet st0 = Tasks.setOfMaps(statuses).oneOf()
    nondet att0 = Tasks.setOfMaps(0.to(MaxAttempts)).oneOf()
    nondet leases0 = leaseU.powerset().oneOf()
    nondet sessions0 = sessionU.powerset().oneOf()
    nondet next0 = 1.to(MaxAttempts * Tasks.size() + 1).oneOf()
    nondet e0 = storedU.oneOf()
    nondet e1 = storedU.oneOf()
    nondet e2 = storedU.oneOf()
    nondet len = 0.to(storedMax).oneOf()
    nondet exp0 = 0.to(MaxExpiries).oneOf()
    nondet crash0 = 0.to(MaxCrashes).oneOf()
    nondet rogue0 = 0.to(MaxRogue).oneOf()
    nondet msgs0 = msgU.powerset().oneOf()
    nondet nacks0 = nackU.powerset().oneOf()
    nondet belief0 = Workers.setOfMaps(ids.powerset()).oneOf()
    nondet pending0 = Workers.setOfMaps(ids.powerset()).oneOf()
    nondet disc0 = nackU.powerset().oneOf()
    val x: World = { st: st0, att: att0, leases: leases0, sessions: sessions0, nextId: next0, stored: List(e0, e1, e2).slice(0, len),
      msgs: msgs0, nacks: nacks0, belief: belief0, pending: pending0, discarded: disc0, expiries: exp0, crashes: crash0, rogue: rogue0 }
    all { indInv(x), w' = x }
  }
  // The generator's domains, as a predicate. `domainClosed` checks that one step from an indInit state stays inside them, so a
  // state reachable at this size can never be missing from the pre-states unnoticed.
  pure def inDomain(x: World): bool = and {
    x.st.keys() == Tasks, x.st.keys().forall(t => statuses.contains(x.st.get(t))),
    x.att.keys() == Tasks, x.att.keys().forall(t => 0.to(MaxAttempts).contains(x.att.get(t))),
    1.to(MaxAttempts * Tasks.size() + 1).contains(x.nextId),
    x.leases.subseteq(leaseU), x.sessions.subseteq(sessionU),
    x.stored.length() <= storedMax, x.stored.indices().forall(i => storedU.contains(x.stored.nth(i))),
    x.msgs.subseteq(msgU), x.nacks.subseteq(nackU), x.discarded.subseteq(nackU),
    x.belief.keys() == Workers, x.belief.keys().forall(y => x.belief.get(y).subseteq(ids)),
    x.pending.keys() == Workers, x.pending.keys().forall(y => x.pending.get(y).subseteq(ids)),
    0.to(MaxExpiries).contains(x.expiries), 0.to(MaxCrashes).contains(x.crashes), 0.to(MaxRogue).contains(x.rogue) }
  // @invariant
  val inductive = indInv(w)
  // @invariant
  val domainClosed = inDomain(w)
}
