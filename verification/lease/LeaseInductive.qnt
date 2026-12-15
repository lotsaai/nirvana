// The inductive invariant of LeaseProtocol: facts about one world `x` that every step preserves, and from which LeaseSpec's
// state invariants follow. Written over a world argument so the induction check can start from any world satisfying it.
module LeaseInductive {
  import LeaseTypes.* from "./LeaseTypes"
  pure def inactive(x: World, id: int): bool = x.leases.exists(l => l.id == id and not(active(l)))
  pure def sessionWorker(x: World, id: int): Set[str] = x.sessions.filter(s => s.id == id).map(s => s.worker)

  pure def indInv(x: World): bool = and {
    // ids are issued one per lease, and attempts are counted by leases
    x.nextId == x.leases.size() + 1,
    x.st.keys().forall(t => x.att.get(t) == x.leases.filter(l => l.task == t).size()),
    // the tables agree: one session per lease, same id, task, worker; leases are numbered by attempt within their task
    x.leases.forall(l => l.id >= 1 and l.id < x.nextId and l.att >= 1 and l.att <= x.att.get(l.task)
      and x.leases.forall(k => (k.id == l.id or (k.task == l.task and k.att == l.att)) implies k == l)),
    x.leases.forall(l => x.sessions.exists(s => s.id == l.id and s.task == l.task and s.worker == l.worker and s.lease == l.id and s.att == l.att)),
    x.sessions.forall(s => x.leases.exists(l => l.id == s.id and l.task == s.task and l.worker == s.worker and s.lease == s.id and s.att == l.att)),
    // an unreleased lease is the latest attempt of a leased task (claim needs every lease released, sweep and cancel release)
    x.leases.forall(l => not(l.released) implies (l.att == x.att.get(l.task) and x.st.get(l.task) == Leased)),
    // a closed session has no active lease
    x.sessions.forall(s => not(s.open) implies inactive(x, s.id)),
    // stored writes: from an existing session, at most the latest attempt, in attempt order; one result, exactly when done
    x.stored.indices().forall(i => x.stored.nth(i).att <= x.att.get(x.stored.nth(i).task)
      and x.sessions.exists(s => s.id == x.stored.nth(i).sid and s.task == x.stored.nth(i).task and s.att == x.stored.nth(i).att)
      and x.msgs.exists(m => m.sid == x.stored.nth(i).sid and m.seq == x.stored.nth(i).seq and m.kind == x.stored.nth(i).kind)
      and x.stored.indices().forall(j => i < j and x.stored.nth(i).task == x.stored.nth(j).task and x.stored.nth(i).kind == WriteK and x.stored.nth(j).kind == WriteK
        implies x.stored.nth(i).att <= x.stored.nth(j).att)),
    // an item is stored once
    x.stored.indices().forall(i => x.stored.indices().forall(j => (x.stored.nth(i).sid == x.stored.nth(j).sid and x.stored.nth(i).seq == x.stored.nth(j).seq and x.stored.nth(i).kind == x.stored.nth(j).kind) implies i == j)),
    x.stored.indices().forall(i => x.stored.indices().forall(j => x.stored.nth(i).kind == ResultK and x.stored.nth(j).kind == ResultK and x.stored.nth(i).task == x.stored.nth(j).task implies i == j)),
    // done has a stored result; a stored result means the task ended, done or failed
    x.st.keys().forall(t => (x.st.get(t) == Done implies x.stored.indices().exists(i => x.stored.nth(i).task == t and x.stored.nth(i).kind == ResultK))
      and (x.stored.indices().exists(i => x.stored.nth(i).task == t and x.stored.nth(i).kind == ResultK) implies (x.st.get(t) == Done or x.st.get(t) == Failed))),
    // workers only hold leases granted to them
    x.belief.keys().forall(y => x.belief.get(y).forall(id => x.leases.exists(l => l.id == id and l.worker == y))),
    x.pending.keys().forall(y => x.pending.get(y).forall(id => x.leases.exists(l => l.id == id and l.worker == y))),
    // messages name an existing session, a result has seq 0 and a write has seq 1 or more, and a worker writing to its own session names its own lease
    x.msgs.forall(m => x.sessions.exists(s => s.id == m.sid) and ((m.kind == ResultK) == (m.seq == 0)) and (sessionWorker(x, m.sid).contains(m.from) implies m.lease == m.sid)),
    // a rejection of a worker's own session means its lease is gone; so does a discard
    x.nacks.forall(n => x.sessions.exists(s => s.id == n.lease) and (sessionWorker(x, n.lease).contains(n.to) implies inactive(x, n.lease))),
    x.discarded.forall(d => inactive(x, d.lease))
  }
}
