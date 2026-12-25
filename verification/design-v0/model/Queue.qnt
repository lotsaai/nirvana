module Queue {
  import Dispatch.* from "./Dispatch"
  pure def spec(p: int,w: int): Spec = { priority: p, weight: w, required: Map() }
  pure val linux = Map("os" -> Set("linux"), "type" -> Set("host"), "agents" -> Set("pi","claude"),
                       "arch" -> Set("aarch64"))
  pure def offer(w: int,role: str,s: int): Bid = { worker: w, slots: s, capacity: 5, held: Set(),
    tags: if (role == "neutral") linux else linux.put("role",Set(role)), socket: true }
  pure val work = Map(10 -> spec(50,1), 9 -> spec(50,3), 4 -> spec(80,2),
    8 -> spec(60,6), 5 -> { ...spec(99,1), required: Map("gpu" -> Set("A")) },
    12 -> { ...spec(50,1), required: Map("agents" -> Set("pi")) })
  pure val bids = Set(offer(1,"neutral",4),offer(2,"light",4),offer(1,"heavy",5))
  pure val jobs = Map(1 -> spec(80,1), 2 -> spec(80,1), 3 -> spec(80,1),
    4 -> spec(50,3), 5 -> spec(50,1))
  pure def bidFor(role: str, slots: int): Bid = { ...offer(1,role,slots), capacity: 4 }
}
module SmallFleet {
  import Queue.*
  import Dispatch(catalog = work, offers = bids, duration = 3, focus = { job: 4, worker: 1 }).*

  // An independent prefix specification. Inspect each candidate against the
  // total cost of strictly earlier awards, without replaying the queue walk.
  def possible(i: int): bool = {
    val j = previous.get(i)
    val s = work.get(i)
    and {
      s.weight <= bid.capacity,
      s.required.keys().forall(k => s.required.get(k).exists(v => tag(bid.tags,k).contains(v))),
      j.phase == Queued or (Set(Leased,Running,Publishing).contains(j.phase) and j.latest.deadline <= clock),
      j.latest.eid == 0 or not(bid.held.contains(j.latest.eid))
    }
  }
  def earlier(i: int,k: int): bool = {
    val a = work.get(i)
    val b = work.get(k)
    val sign = if (tag(bid.tags,"role").contains("light")) 1
               else if (tag(bid.tags,"role").contains("heavy")) -1 else 0
    a.priority > b.priority or (a.priority == b.priority and
      (sign*a.weight < sign*b.weight or (sign*a.weight == sign*b.weight and i < k)))
  }
  def costOf(ids: Set[int]): int = ids.fold(0,(a,i) => a+work.get(i).weight)
  val prefixCheck = (tx.msg.op == Claim and tx.admitted) implies work.keys().forall(i => {
    val higher = work.keys().filter(k => possible(k) and earlier(k,i))
    val preceding = higher.intersect(tx.targets)
    val blocked = not(tag(bid.tags,"role").contains("light")) and preceding != higher
    tx.targets.contains(i) iff (possible(i) and not(blocked) and
      costOf(preceding)+work.get(i).weight <= bid.slots)
  })
  val grantCheck = tx.msg.op == Claim implies and {
    (not(tx.admitted) implies (books == previous and tx.targets == Set())),
    (tx.admitted implies costOf(tx.targets) <= bid.slots),
    tx.targets.forall(i => {
      val j = books.get(i)
      and { possible(i), tx.sources.get(i) == j.latest.recovery, j.latest.owner == bid.worker, j.latest.deadline == clock+3,
        j.latest.eid > previous.get(i).latest.eid, j.latest.release == Live,
        j.phase == (if (previous.get(i).phase == Publishing) Publishing else Leased),
        tx.targets.forall(k => k >= i or books.get(k).latest.eid < j.latest.token) }
    })
  }
  val multi = tx.msg.op == Claim and tx.targets.size() > 1
  val missed = multi and not(gotAnswer)
  val empty = tx.msg.op == Claim and reply == "empty"
  run agentTagsTest = {
    val claude = { ...offer(1,"neutral",4), tags: linux.put("agents",Set("claude")) }
    val pi = { ...offer(2,"neutral",4), tags: linux.put("agents",Set("pi")) }
    val onlyClaude = { ...spec(50,1), required: Map("agents" -> Set("claude")) }
    val either = { ...spec(50,1), required: Map("agents" -> Set("claude","pi")) }
    init.then(acquire(claude,0,true)).expect(tx.targets == Set(4) and prefixCheck and
        matchTags(onlyClaude,claude) and not(matchTags(onlyClaude,pi)) and
        matchTags(either,claude) and matchTags(either,pi))
  }
  run releasedTest = init.then(acquire(offer(1,"neutral",1),0,true))
    .expect(watched and bid.slots == 1 and not(won) and tx.targets == Set())
    .then(acquire(offer(1,"neutral",1),0,true)).expect(watched and not(room) and not(won))
    .then(acquire(offer(1,"neutral",2),0,true)).expect(won and headDecision)
  run neutralTest = init.then(acquire(offer(1,"neutral",4),0,true))
    .expect(tx.targets == Set(4) and ordered and awards)
  run heavyTest = init.then(acquire(offer(1,"heavy",5),0,true))
    .expect(tx.targets == Set(4,9) and ordered and awards)
  run lightTest = init.then(acquire(offer(2,"light",4),0,true))
    .expect(tx.targets == Set(4,10,12) and ordered and awards)
  pure val heavy = offer(1,"heavy",5)
  run independentRetryTest = init.then(acquire(heavy,0,false))
    .expect(missed and tx.targets == Set(4,9))
    .then(acquire(heavy,1,false))
    .expect(tx.targets == Set(10,12) and books.get(4) == previous.get(4) and
      books.get(9) == previous.get(9) and books.get(4).latest.deadline == 3 and allocationCursor)
    .then(acquire(heavy,2,true))
    .expect(reply == "empty" and books == previous and allocationCursor)
    .then(acquire(heavy,3,true))
    .expect(tx.targets == Set(4,9) and books.get(4).latest.deadline == 6 and
      books.get(4).prior.head().release == Reassigned and
      books.get(4).latest.eid > books.get(4).prior.head().eid and allocationCursor)
  run recoveryClaimTest = init.then(acquire(offer(1,"neutral",4),0,true))
    .then(serve(4,request(Start,1,books.get(4).latest.token),0))
    .then(serve(4,request(Publish,1,books.get(4).latest.token),0))
    .then(acquire(offer(2,"neutral",4),3,false))
    .expect(tx.sources.get(4).origin == books.get(4).prior.head().eid)
    .then(acquire(offer(2,"neutral",4),4,true))
    .expect(not(tx.targets.contains(4)) and books.get(4) == previous.get(4))
  run lostBatchTest = init.then(acquire(heavy,0,false))
    .expect(missed and awards).then(acquire(offer(2,"heavy",5),3,true))
    .expect(tx.targets == Set(4,9) and frame and awards and
            books.get(9).prior.head().release == Reassigned)
  run alienExecutionTest = init.then(acquire(heavy,0,true))
    .then(acquire({ ...offer(2,"heavy",5), held: Set(books.get(4).latest.eid) },3,true))
    .expect(reply == "no_such_execution" and books == previous and tx.targets == Set() and frame)
    .then(acquire({ ...heavy, held: Set(999) },3,true)).expect(reply == "no_such_execution" and books == previous)
  run heldTest = init.then(acquire(offer(1,"neutral",4),0,true))
    .then(acquire({ ...offer(1,"neutral",4), held: Set(books.get(4).latest.eid) },3,true))
    .expect(tx.targets == Set(9,10) and ordered and books.get(4).phase == Queued)
  action invalid(tags: Tags): bool = acquire({ ...offer(1,"neutral",4), tags: tags },0,true)
  run invalidTagsTest = init.then(invalid(linux.put("role",Set("heavy","light"))))
    .expect(reply == "bad_request" and awards)
    .then(invalid(linux.put("os",Set("linux","mac")))).expect(reply == "bad_request")
    .then(invalid(linux.put("role",Set("other")))).expect(reply == "bad_request")
  run invalidBidTest = init.then(acquire({ ...offer(1,"heavy",6), socket: false },0,true))
    .expect(reply == "bad_request" and books == previous)
    .then(acquire({ ...offer(1,"light",4), tags: Map() },0,true))
    .expect(reply == "bad_request" and books == previous)
    .then(acquire({ ...offer(1,"light",4), socket: false },0,true))
    .expect(reply == "not_connected" and books == previous)
  // One neutral worker can fit #9, but higher-priority #4 repeatedly
  // expires after a lost answer. The same enabled situation recurs.
  pure val three = { ...offer(1,"neutral",3), capacity: 3 }
  run priorityTest = init.then(acquire(three,0,false)).expect(tx.targets == Set(4))
    .then(acquire(three,3,false)).then(acquire(three,6,false))
    .expect(books.get(9).phase == Queued and tx.targets == Set(4) and ordered)
  // The lighter job can skip over a too-heavy-for-the-remainder job even
  // across a priority boundary.
  run lightSkipTest = init.then(acquire(offer(2,"light",1),0,true))
    .expect(tx.targets == Set(10) and ordered and awards)
}

module ReleasedSlots {
  import Queue.*
  import Dispatch(catalog = jobs, offers = Set(bidFor("neutral",4)), duration = 3, focus = { job: 4, worker: 1 }).*
  action finish(i: int): bool = serve(i,request(Finish,1,books.get(i).latest.token),0)
  action claimAt(role: str, slots: int): bool = acquire(bidFor(role,slots),0,true)
  run accumulatingSlotsTest = init.then(claimAt("neutral",4))
    .expect(tx.targets == Set(1,2,3))
    .then(claimAt("neutral",1)).expect(headClaim(4,1) and reply == "empty" and headDecision)
    .then(finish(1)).then(claimAt("neutral",2))
    .expect(headClaim(4,1) and reply == "empty" and headDecision)
    .then(finish(2)).then(claimAt("neutral",3))
    .expect(headClaim(4,1) and tx.targets == Set(4) and headDecision and won and books.get(4).latest.owner == 1 and books.get(4).latest.release == Live)
  // The same lighter job takes the released slots when the role skips the heavy head.
  run interruptedHeadTest = init.then(claimAt("neutral",4)).then(claimAt("neutral",2))
    .expect(watched and not(room)).then(acquire(bidFor("neutral",1),3,true))
    .expect(not(watched)).then(acquire(bidFor("neutral",2),3,true))
    .then(acquire(bidFor("neutral",1),3,true)).expect(watched and not(room))
    .then(acquire(bidFor("neutral",3),3,true)).expect(room and won and headDecision)
  run skipBreaksAccumulationTest = init.then(claimAt("neutral",4))
    .then(claimAt("light",1))
    .expect(tx.targets == Set(5) and not(headClaim(4,1)) and books.get(4).phase == Queued)
}
