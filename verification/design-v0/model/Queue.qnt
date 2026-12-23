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
}
module SmallFleet {
  import Queue.*
  import Dispatch(catalog = work, offers = bids, duration = 3).*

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
  def weightOf(ids: Set[int]): int = ids.fold(0,(a,i) => a+work.get(i).weight)
  val ordered = (tx.msg.op == Claim and tx.admitted) implies work.keys().forall(i => {
    val higher = work.keys().filter(k => possible(k) and earlier(k,i))
    val preceding = higher.intersect(tx.targets)
    val blocked = not(tag(bid.tags,"role").contains("light")) and preceding != higher
    tx.targets.contains(i) iff (possible(i) and not(blocked) and
      weightOf(preceding)+work.get(i).weight <= bid.slots)
  })
  val awards = tx.msg.op == Claim implies and {
    (not(tx.admitted) implies (books == previous and tx.targets == Set())),
    (tx.admitted implies weightOf(tx.targets) <= bid.slots),
    tx.targets.forall(i => {
      val j = books.get(i)
      and { possible(i), j.latest.owner == bid.worker, j.latest.deadline == clock+3,
        j.latest.eid > previous.get(i).latest.eid, j.latest.release == Live,
        j.phase == (if (previous.get(i).phase == Publishing) Publishing else Leased),
        tx.targets.forall(k => k >= i or books.get(k).latest.eid < j.latest.token) }
    })
  }
  val multi = tx.msg.op == Claim and tx.targets.size() > 1
  val missed = multi and not(gotAnswer)
  val empty = tx.msg.op == Claim and reply == "empty"
  run neutralTest = init.then(acquire(offer(1,"neutral",4),0,true))
    .expect(tx.targets == Set(4) and ordered and awards)
  run heavyTest = init.then(acquire(offer(1,"heavy",5),0,true))
    .expect(tx.targets == Set(4,9) and ordered and awards)
  run lightTest = init.then(acquire(offer(2,"light",4),0,true))
    .expect(tx.targets == Set(4,10,12) and ordered and awards)
  run lostBatchTest = init.then(acquire(offer(1,"heavy",5),0,false))
    .expect(missed and awards).then(acquire(offer(2,"heavy",5),3,true))
    .expect(tx.targets == Set(4,9) and frame and awards and
            books.get(9).prior.head().release == Reassigned)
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
