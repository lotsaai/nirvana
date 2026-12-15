// What the lease protocol must achieve, with no leases, workers or messages (the role Consensus plays
// for Paxos). A task is run by numbered attempts. At most one attempt owns it at a time, only the
// owner's writes are accepted, and a result ends the task for good.
module LeaseSpec {
  import LeaseTypes.* from "./LeaseTypes"
  const Tasks: Set[str]
  const MaxAttempts: int
  const MaxLog: int   // only to keep the state space finite: the longest log explored
  // att: attempts started; owner: the attempt that owns the task (0 = none); log: accepted writes, tagged
  // with their attempt, in acceptance order; res: the attempt whose result was accepted (0 = none). The result is the
  // task's end, as done or as failed; a task also fails when it runs out of attempts, and then has no result.
  type T = { st: Status, att: int, owner: int, log: List[int], res: int }
  pure val fresh: T = { st: Queued, att: 0, owner: 0, log: List(), res: 0 }
  pure def terminal(a: T): bool = a.st == Done or a.st == Failed or a.st == Cancelled

  // Every way a task changes. An attempt is claimed, the owner writes or ends the task with a result, the
  // owner loses ownership, an ownerless task is requeued (or failed at the limit), and a live task is cancelled.
  pure def succ(a: T): Set[T] = Set(
    if (a.st == Queued) Set({ ...a, st: Leased, att: a.att + 1, owner: a.att + 1 }) else Set(),
    if (a.owner != 0 and a.log.length() < MaxLog) Set({ ...a, log: a.log.append(a.owner) }) else Set(),
    if (a.owner != 0) Set({ ...a, st: Done, owner: 0, res: a.owner }, { ...a, st: Failed, owner: 0, res: a.owner }) else Set(),
    if (a.owner != 0) Set({ ...a, owner: 0 }) else Set(),
    if (a.st == Leased and a.owner == 0) Set({ ...a, st: if (a.att >= MaxAttempts) Failed else Queued }) else Set(),
    if (a.st == Queued or a.st == Leased) Set({ ...a, st: Cancelled, owner: 0 }) else Set()
  ).flatten()
  pure def moves(a: T, b: T): bool = succ(a).contains(b)

  var tasks: str -> T
  action init = tasks' = Tasks.mapBy(t => fresh)
  action step = {
    nondet t = Tasks.oneOf()
    nondet b = succ(tasks.get(t)).oneOf()
    tasks' = tasks.set(t, b)
  }

  // The theorems.
  pure def ordered(a: T): bool = a.log.indices().forall(i => a.log.indices().forall(j => i < j implies a.log.nth(i) <= a.log.nth(j)))
  pure def oneResult(a: T): bool = (a.st == Done implies a.res != 0) and (a.res != 0 implies terminal(a))
  pure def ownerIsLatest(a: T): bool = a.owner != 0 implies (a.st == Leased and a.owner == a.att)
  pure def safe(a: T): bool = ordered(a) and oneResult(a) and ownerIsLatest(a)
  // @invariant
  val safeTasks = Tasks.forall(t => safe(tasks.get(t)))
  // @temporal
  temporal terminalIsFinal = always(Tasks.forall(t => terminal(tasks.get(t)) implies next(tasks).get(t) == tasks.get(t)).orKeep(tasks))
  // @temporal
  temporal nothingAfterResult = always(Tasks.forall(t => tasks.get(t).res != 0 implies next(tasks.get(t).log) == tasks.get(t).log).orKeep(tasks))
}
