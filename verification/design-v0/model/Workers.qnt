module Workers {
  import Crew(weights = Map(3 -> 2,5 -> 1,7 -> 2), capacity = 3, detached = Set(9,10),
    ttl = 2, sockets = Set(4,1,6,2)).* from "./Crew"
  run coalesceTest = init.then(open(4)).then(claim).then(notify).expect(coalescing and crewSafe)
    .then(notify).expect(suppressed and crewSafe).then(grant(Set())).expect(not(coalescing) and crewSafe)
    .then(claim).expect(polling and crewSafe)
  run wakeTest = init.then(open(4)).then(claim).then(grant(Set()))
    .then(notify).expect(scheduledWake and crewSafe)
    .then(4.reps(_ => claim)).expect(not(polling))
    .then(claim).expect(polling and not(scheduledWake) and crewSafe)
  run full = init.then(open(4)).then(claim).then(grant(Set(3,5)))
    .then(launch(3)).then(launch(5)).then(tool(3,9)).then(tool(5,10))
    .expect(concurrent and slots == 0 and crewSafe)
  run blockedClockTest = init.then(claim).expect(blockedTick and not(polling))
    .then(open(4)).then(claim).then(claim).expect(blockedTick and polling and crewSafe)
    .then(grant(Set(3,5))).then(claim).expect(blockedTick and slots == 0 and not(polling))
    .then(cancel(4)).then(claim).expect(blockedTick and due == Set(3,5) and crewSafe)
  run cancelAllTest = full.then(cancel(4)).expect(renewAll and due == Set(3,5))
    .then(renew(5,false)).expect(due == Set(3)).then(renew(3,false)).expect(due == Set() and crewSafe)
  run cancelledFinishTest = full.then(cancel(4)).then(renew(5,false)).then(cancelling(3))
    .then(persist(3)).then(signal(3)).then(sweep(3)).expect(slots == 0 and held == Set(3,5))
    .then(finish(3)).then(release(3)).expect(slots == 2 and held == Set(5) and alive(5) and crewSafe)
  run reconnectTest = full.then(crash).then(restart).then(open(1)).then(renew(5,false))
    .then(unanswered(20)).expect(retryIn == 4 and slots == 0 and crewSafe)
    .then(4.reps(_ => waitSecond)).then(open(2)).expect(due == Set(3,5) and crewSafe)
  run earlyReleaseTest = full.then(cancel(4)).then(renew(3,true)).then(signal(3))
    .expect(alive(3)).then(release(3).fail())
  run noChildSignalTest = init.then(open(4)).then(claim).then(grant(Set(3)))
    .then(cancel(4)).then(renew(3,true)).then(signal(3).fail())
  run lostBeforeLaunchTest = init.then(open(4)).then(claim).then(grant(Set(3)))
    .then(cancel(4)).then(renew(3,true)).then(release(3)).expect(slots == 3 and crewSafe)
  run isolationTest = full.then(crash).then(restart).then(open(1)).expect(due == Set(3,5))
    .then(renew(5,false)).then(renew(3,true)).expect(held == Set(5) and slots == 0)
    .then(signal(3)).expect(alive(3) and slots == 0 and crewSafe)
    .then(sweep(3)).expect(not(alive(3)) and alive(5) and crewSafe)
    .then(release(3)).expect(slots == 2).then(cancel(4)).expect(due == Set())
    .then(claim).then(grant(Set(7))).then(launch(7)).expect(slots == 0 and concurrent and crewSafe)
}

module Registrations {
  pure val first = { version: 4, tags: Set(1), capacity: 2 }
  pure val secondProfile = { version: 1, tags: Set(2,3), capacity: 7 }
  import Presence(lifetime = 3, profiles = Set(first,secondProfile), handles = Set(9,4,3,8,5)).* from "./Presence"
  run evictTest = init.then(register(9,first)).then(register(4,secondProfile))
    .expect(evicted and link.row == secondProfile and link.sockets == Set(4))
    .then(message(9)).expect(dropped).then(close(9)).expect(active)
    .then(message(4)).expect(delivered).then(close(4)).expect(not(active) and link.row == secondProfile)
    .then(message(4)).expect(not(delivered)).then(register(3,first)).expect(active and link.row == first)
  run prematureOpenTest = init.then(failed(3)).then(second).then(register(4,first).fail())
  run retryTest = init.then(register(4,first)).then(close(4)).expect(link.wait == 0)
    .then(failed(1)).then(second).then(failed(6)).expect(link.wait == 6)
    .then(6.reps(_ => second)).then(failed(99)).expect(capped and retryBound and not(active))
    .then(6.reps(_ => second)).then(register(9,secondProfile)).expect(active and link.wait == 0)
}

module Stops {
  import Journal(executions = Set(3,5), tools = Set(7,8)).* from "./Journal"
  run live = init.then(launch(3)).then(launch(5)).then(detach(3,7)).then(detach(5,8))
  run unsavedStopTest = live.then(decide(3,Hang)).then(signal(3).fail())
  run reusedSignalTest = live.then(decide(3,Cancelled)).then(persist(3)).then(reuse(3)).then(signal(3).fail())
  run beforeWriteTest = live.then(decide(3,Hang)).then(crash).then(restart)
    .expect(worker.intent.get(3) == NoneYet and row(3).reason == NoneYet and not(quiet(3)))
  run beforeSignalTest = live.then(decide(3,Cancelled)).then(persist(3)).then(crash).then(restart)
    .expect(worker.intent.get(3) == Cancelled).then(signal(3)).then(sweep(3))
    .expect(quiet(3) and not(quiet(5)) and row(3).reason == Cancelled and safeJournal)
  run afterSignalTest = live.then(decide(3,Hang)).then(persist(3)).then(signal(3)).then(crash)
    .then(restart).then(sweep(3)).then(crash).then(restart).then(resume(3))
    .expect(row(3).retries == 1 and row(3).reason == NoneYet and safeJournal)
  run reusedLeaderTest = live.then(decide(3,Stale)).then(persist(3)).then(reuse(3))
    .then(crash).then(restart).then(sweep(3))
    .expect(quiet(3) and worker.processes.get(3) == { owner: 0, tag: 0, start: row(3).start+1 } and worker.processes.get(8).owner == 5 and safeJournal)
  run recordedResultTest = live.then(decide(3,Result)).then(persist(3)).then(crash).then(restart)
    .then(signal(3)).then(sweep(3)).expect(quiet(3) and row(3).reason == Result and safeJournal)
  val swept = verb == "sweep"
  val restored = verb == "restart" and executions.exists(i => row(i).reason != NoneYet)
  val resumed = verb == "resume"
}
