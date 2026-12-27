// docs/design/v0.md 65–71, 413–416, 700–736, 787–800.
module dispatch {
  type Worker = A | B
  type Role = Neutral | Heavy | Light
  // The oldest job is also the lowest priority, so UUID order alone is wrong.
  type Job = Small | Medium | Large
  type Grant = G1 | G2 | G3 | G4
  type Life = Active | Expired | Reassigned | Finished
  type Lease = { worker: Worker, job: Job, life: Life }
  type Book = Grant -> Lease
  type Claim = { capacity: int, slots: int, executionIds: Set[Grant] }
  type Selection = { picked: Set[Job], left: int, blocked: bool }

  pure val workers = Set(A, B)
  pure val roles = Set(Neutral, Heavy, Light)
  pure val jobs = Set(Medium, Large, Small)
  pure val grants = Set(G1, G2, G3, G4)

  pure def weight(j: Job): int = if (j == Small) 1 else if (j == Medium) 2 else 3

  pure def priority(j: Job): int = if (j == Small) 50 else 100

  pure def capacity(w: Worker): int = if (w == A) 4 else 2

  pure def earlier(i: Job, j: Job): bool =
    (i == Small and j != Small) or (i == Medium and j == Large)

  pure def before(i: Job, j: Job, role: Role): bool =
    if (priority(i) != priority(j)) priority(i) > priority(j)
    else if (role == Neutral or weight(i) == weight(j)) earlier(i, j)
    else if (role == Heavy) weight(i) > weight(j) else weight(i) < weight(j)

  // 703–715. An expired publishing lease and an expired ordinary lease have
  // identical eligibility. Selection uses only the claim, not daemon state.
  pure def eligible(book: Book, c: Claim): Set[Job] = jobs.filter(j =>
    weight(j) <= c.capacity and book.keys().forall(g => {
      val l = book.get(g)
      l.job != j or l.life == Reassigned or
        (l.life == Expired and not(c.executionIds.contains(g)))
    }))

  pure def consider(p: Selection, j: Job, candidates: Set[Job], role: Role): Selection =
    if (p.blocked or not(candidates.contains(j))) p
    else if (weight(j) > p.left) { ...p, blocked: role != Light }
    else { ...p, picked: p.picked.union(Set(j)), left: p.left - weight(j) }

  pure def order(role: Role): (Job, Job, Job) = {
    val a = if (before(Large, Medium, role)) Large else Medium
    val b = if (a == Large) Medium else Large
    if (before(Small, a, role)) (Small, a, b)
    else if (before(Small, b, role)) (a, Small, b)
    else (a, b, Small)
  }

  pure def chooseJobs(book: Book, c: Claim, role: Role): Selection = {
    val candidates = eligible(book, c)
    val empty = { picked: Set(), left: c.slots, blocked: false }
    val ordered = order(role)
    val one = consider(empty, ordered._1, candidates, role)
    val two = consider(one, ordered._2, candidates, role)
    consider(two, ordered._3, candidates, role)
  }

  pure def fresh(book: Book): Grant =
    if (not(book.keys().contains(G1))) G1
    else if (not(book.keys().contains(G2))) G2
    else if (not(book.keys().contains(G3))) G3 else G4

  pure def grant(book: Book, w: Worker, j: Job, picked: Set[Job]): Book =
    if (not(picked.contains(j))) book
    else {
      val released = book.keys().mapBy(g => {
        val l = book.get(g)
        if (l.job == j and l.life == Expired) { ...l, life: Reassigned } else l
      })
      released.put(fresh(book), { worker: w, job: j, life: Active })
    }

  pure def allocate(book: Book, w: Worker, role: Role, picked: Set[Job]): Book = {
    val ordered = order(role)
    val one = grant(book, w, ordered._1, picked)
    val two = grant(one, w, ordered._2, picked)
    grant(two, w, ordered._3, picked)
  }

  var leases: Book
  var held: Worker -> Set[Grant]
  var replies: Worker -> Set[Grant]

  // Displaced executions still occupy slots, even after a later claim succeeded.
  def load(ids: Set[Grant]): int = {
    val twos = ids.filter(g => leases.get(g).job == Medium)
    val threes = ids.filter(g => leases.get(g).job == Large)
    ids.size() + twos.size() + 2 * threes.size()
  }

  def claimFor(w: Worker): Claim = {
    capacity: capacity(w),
    slots: capacity(w) - load(held.get(w)),
    executionIds: held.get(w),
  }

  // 605–606, 711–716. Never truncate a batch to fit the finite identity pool.
  action claim(w: Worker, role: Role): bool = {
    val c = claimFor(w)
    val picked = chooseJobs(leases, c, role).picked
    val allocated = allocate(leases, w, role, picked)
    all {
      c.slots > 0,
      replies.get(w) == Set(),
      picked.size() <= grants.exclude(leases.keys()).size(),
      leases' = allocated,
      replies' = replies.set(w, allocated.keys().exclude(leases.keys())),
      held' = held,
    }
  }

  action answer(w: Worker, delivered: bool): bool = all {
    replies.get(w) != Set(),
    held' = if (delivered) held.set(w, held.get(w).union(replies.get(w))) else held,
    replies' = replies.set(w, Set()),
    leases' = leases,
  }

  action expire(g: Grant): bool = all {
    leases.get(g).life == Active,
    leases' = leases.setBy(g, l => { ...l, life: Expired }),
    replies' = replies,
    held' = held,
  }

  // Delivered renewal: old holder either revives its lease or learns it is stale.
  action renew(w: Worker, g: Grant): bool = {
    val stale = leases.get(g).life == Reassigned
    all {
      held.get(w).contains(g),
      leases' = if (stale) leases else leases.setBy(g, l => { ...l, life: Active }),
      held' = if (stale) held.set(w, held.get(w).exclude(Set(g))) else held,
      replies' = replies,
    }
  }

  action finish(w: Worker, g: Grant): bool = all {
    held.get(w).contains(g),
    leases.get(g).life == Active,
    leases' = leases.setBy(g, l => { ...l, life: Finished }),
    held' = held.set(w, held.get(w).exclude(Set(g))),
    replies' = replies,
  }

  action init = all {
    leases' = Set().mapBy(g => { worker: A, job: Small, life: Active }),
    held' = workers.mapBy(w => Set()),
    replies' = workers.mapBy(w => Set()),
  }

  action step = any {
    {
      nondet w = workers.oneOf()
      nondet role = roles.oneOf()
      claim(w, role)
    },
    {
      nondet w = workers.oneOf()
      nondet delivered = Bool.oneOf()
      answer(w, delivered)
    },
    {
      nondet g = leases.keys().oneOf()
      val w = leases.get(g).worker
      any { expire(g), renew(w, g), finish(w, g) }
    },
  }

  invariant exclusive = jobs.forall(j => leases.keys().filter(g => {
    val l = leases.get(g)
    l.job == j and l.life != Reassigned
  }).size() <= 1)

  invariant capacityRespected = workers.forall(w => {
    val occupied = held.get(w).union(replies.get(w))
    load(occupied) <= capacity(w) and occupied.forall(g => leases.get(g).worker == w)
  })

  pure def cost(picked: Set[Job]): int =
    (if (picked.contains(Small)) 1 else 0) +
    (if (picked.contains(Medium)) 2 else 0) +
    (if (picked.contains(Large)) 3 else 0)

  // 718–736. A skipped eligible job must not fit; for blocking roles it
  // excludes the entire suffix, even when a later job would fit.
  invariant orderedClaims = workers.forall(w => roles.forall(role => {
    val c = claimFor(w)
    val result = chooseJobs(leases, c, role)
    val skipped = eligible(leases, c).exclude(result.picked)
    c.slots > 0 implies and {
      result.picked.forall(j => c.executionIds.forall(g =>
        leases.get(g).job != j or leases.get(g).life == Reassigned)),
      cost(result.picked) <= c.slots,
      skipped.forall(j => {
        val budget = c.slots - cost(result.picked.filter(k => before(k, j, role)))
        weight(j) > budget or
          (role != Light and skipped.exists(k => before(k, j, role) and weight(k) > budget))
      }),
      role != Light implies skipped.forall(j =>
        result.picked.forall(k => before(k, j, role))),
    }
  }))

  observation batch = workers.exists(w => replies.get(w).size() > 1)
  observation displaced = workers.exists(w => held.get(w).exists(g => leases.get(g).life == Reassigned))
  observation lost = leases.keys().exists(g => {
    val l = leases.get(g)
    l.life == Active and not(held.get(l.worker).union(replies.get(l.worker)).contains(g))
  })
  observation blocked = chooseJobs(leases, claimFor(A), Neutral).blocked
  observation bypass = chooseJobs(leases, claimFor(A), Light).picked.contains(Small) and blocked
  observation oversize = chooseJobs(leases, claimFor(B), Heavy).picked.contains(Small) and
    leases.keys().forall(g => leases.get(g).job != Large)
}
