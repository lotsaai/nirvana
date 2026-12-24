// Process identities and execution tags are equality-only symbols.
// §5.9. A process table shared by concurrent executions. Each execution has
// a distinct leader PID (represented by its ID); detached tools use other PIDs.
module Journal {
  const executions: Set[int]
  const tools: Set[int]
  type Cause = NoneYet | Hang | Cancelled | Stale | Result
  type Process = { owner: int, tag: int, start: int }
  type Entry = { start: int, reason: Cause, retries: int }
  type Worker = { online: bool, intent: int -> Cause, db: int -> Entry, processes: int -> Process }
  var worker: Worker
  var prev: Worker
  var verb: str
  var target: int
  pure val empty: Process = { owner: 0, tag: 0, start: 0 }
  pure val vacant: Entry = { start: 0, reason: NoneYet, retries: 0 }
  pure def child(i: int,t: int): Process = { owner: i, tag: i, start: t }
  val pids = executions.union(tools)
  val blank = { online: true, intent: executions.mapBy(_ => NoneYet), db: executions.mapBy(_ => vacant),
    processes: pids.mapBy(_ => empty) }
  action init = all {
    not(pids.contains(0)), tools.intersect(executions) == Set(), worker' = blank, prev' = blank,
    verb' = "init", target' = 0
  }
  action change(name: str,i: int,w: Worker): bool = all {
    prev' = worker, worker' = w, verb' = name, target' = i
  }
  def quiet(i: int): bool = pids.forall(p => worker.processes.get(p).owner != i)
  def row(i: int): Entry = worker.db.get(i)
  action launch(i: int): bool = all {
    worker.online, row(i) == vacant,
    change("launch",i,{ ...worker, db: worker.db.put(i,{ ...vacant, start: 1 }),
      processes: worker.processes.put(i,child(i,1)) })
  }
  action detach(i: int,p: int): bool = all {
    tools.contains(p), worker.processes.get(p) == empty, worker.processes.get(i).owner == i,
    change("tool",i,{ ...worker, processes: worker.processes.put(p,child(i,row(i).start)) })
  }
  // An unrelated process now has the old PID, but not the recorded start time.
  action reuse(i: int): bool = all {
    worker.processes.get(i).owner == i,
    change("reuse",i,{ ...worker, processes: worker.processes.put(i,{ owner: 0, tag: 0, start: row(i).start+1 }) })
  }
  action decide(i: int,c: Cause): bool = all {
    worker.online, row(i).start > 0, row(i).reason == NoneYet, worker.intent.get(i) == NoneYet,
    c != NoneYet, change("decide",i,{ ...worker, intent: worker.intent.put(i,c) })
  }
  action persist(i: int): bool = all {
    worker.online, worker.intent.get(i) != NoneYet, row(i).reason == NoneYet,
    change("persist",i,{ ...worker, db: worker.db.put(i,{ ...row(i), reason: worker.intent.get(i) }) })
  }
  action crash = all {
    worker.online, change("crash",0,{ ...worker, online: false, intent: blank.intent })
  }
  action restart = all {
    not(worker.online), change("restart",0,{ ...worker, online: true,
      intent: executions.mapBy(i => row(i).reason) })
  }
  action signal(i: int): bool = all {
    worker.online, row(i).reason != NoneYet, row(i).start > 0, worker.processes.get(i).start == row(i).start,
    change("signal",i,{ ...worker, processes: worker.processes.put(i,empty) })
  }
  action sweep(i: int): bool = all {
    worker.online, row(i).reason != NoneYet, worker.processes.get(i).start != row(i).start,
    pids.exists(p => worker.processes.get(p).tag == i),
    change("sweep",i,{ ...worker, processes: pids.mapBy(p => {
      val proc = worker.processes.get(p)
      if (proc.tag == i) empty else proc
    }) })
  }
  // Resumes here are hang recovery with an existing session. A reused PID
  // remains occupied; no new child can take it until its occupant exits.
  action resume(i: int): bool = all {
    worker.online, quiet(i), worker.processes.get(i) == empty, worker.intent.get(i) == Hang, row(i).retries < 5,
    row(i).reason == Hang,
    change("resume",i,{ ...worker, intent: worker.intent.put(i,NoneYet),
      db: worker.db.put(i,{ start: row(i).start+1, reason: NoneYet, retries: row(i).retries+1 }),
      processes: worker.processes.put(i,child(i,row(i).start+1)) })
  }
  action manage(i: int,causes: Set[Cause]): bool = {
    nondet cause = causes.oneOf()
    nondet p = tools.oneOf()
    any { decide(i,cause), detach(i,p), reuse(i), persist(i), signal(i), sweep(i), resume(i) }
  }
  action step = {
    nondet i = executions.oneOf()
    any { launch(i), manage(i,Set(Hang,Cancelled,Stale,Result)), crash, restart }
  }
  invariant writeAhead = (verb == "signal" or verb == "sweep") implies
    (prev.online and prev.db.get(target).reason != NoneYet)
  invariant crashSafe = and {
    ((verb == "restart" or verb == "crash") implies (worker.db == prev.db and worker.processes == prev.processes)),
    (verb == "restart" implies executions.forall(i => worker.intent.get(i) == prev.db.get(i).reason))
  }
  invariant isolated = (verb == "signal" or verb == "sweep") implies pids.forall(p => {
    val proc = prev.processes.get(p)
    val killed = if (verb == "signal") p == target else proc.tag == target
    if (killed) proc.owner == target and worker.processes.get(p) == empty
    else worker.processes.get(p) == proc
  })
  invariant sweepTags = verb == "sweep" implies pids.forall(p =>
    worker.processes.get(p) == (if (prev.processes.get(p).tag == target) empty else prev.processes.get(p)))
  invariant leaderIdentity = verb == "signal" implies prev.processes.get(target).start == prev.db.get(target).start
  invariant resumedHang = verb == "resume" implies
    (prev.db.get(target).reason == Hang and pids.forall(p => prev.processes.get(p).owner != target))
  val safeJournal = writeAhead and crashSafe and isolated and resumedHang and sweepTags and leaderIdentity
}
