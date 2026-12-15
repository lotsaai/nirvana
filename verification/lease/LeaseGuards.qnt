// The guards as the code enforces them. A mutant (mutants.qnt) replaces exactly one of these.
module LeaseGuards {
  import LeaseTypes.* from "./LeaseTypes"
  // tasks.ts claim: the task is queued and no lease of it is unreleased (the partial unique index leases_one_active)
  pure def claimCheck(st: Status, ls: Set[Lease]): bool = st == Queued and ls.forall(l => l.released)
  // sessions.ts:79: the session is the sender's, for the lease the message names
  pure def ownerCheck(s: Session, m: Msg): bool = s.worker == m.from and s.lease == m.lease
  // holder.ts: the lease of the message is for this session's task and sender, and is unreleased and unexpired
  pure def holderCheck(l: Lease, m: Msg, s: Session): bool = l.task == s.task and l.worker == m.from and not(l.released) and not(l.expired)
  // sessions.ts: the session is still running
  pure def openCheck(s: Session): bool = s.open
  // tasks.ts sweep: an expired lease is released
  pure def sweepReleases(l: Lease): Lease = { ...l, released: true }
  // tasks.ts cancel: done and failed tasks are refused
  pure def cancelCheck(st: Status): bool = st != Done and st != Failed
}
