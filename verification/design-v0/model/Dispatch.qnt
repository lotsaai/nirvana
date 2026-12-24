module Dispatch {
  import Protocol.* from "./Protocol"
  export Protocol.*
  type Tags = str -> Set[str]
  type Spec = { weight: int, priority: int, required: Tags }
  type Bid = { worker: int, slots: int, capacity: int, tags: Tags, held: Set[int], socket: bool }
  type Plan = { chosen: Set[int], left: int, blocked: bool, todo: Set[int] }
  type Books = int -> Job
  // One admission decision and time for the entire transaction.
  type Transaction = { targets: Set[int], sources: int -> Recovery, msg: Request, admitted: bool, atTime: int, first: int }
  const catalog: int -> Spec
  const offers: Set[Bid]
  const duration: int
  // Observe an arbitrary job and worker without restricting dispatch.
  type Watch = { job: int, worker: int }
  const focus: Watch
  var books: Books
  var previous: Books
  var tx: Transaction
  var bid: Bid
  var clock: int
  var nextId: int
  var gotAnswer: bool

  pure def tag(tags: Tags,k: str): Set[str] =
    if (tags.keys().contains(k)) tags.get(k) else if (k == "role") Set("neutral") else Set()
  pure def wellFormed(b: Bid): bool = and {
    b.slots > 0, b.slots <= b.capacity,
    Set("os","arch","type").forall(k => tag(b.tags,k).size() == 1),
    tag(b.tags,"agents").size() > 0, tag(b.tags,"role").size() == 1,
    tag(b.tags,"role").subseteq(Set("neutral","light","heavy"))
  }
  pure def matchTags(s: Spec,b: Bid): bool = s.required.keys().forall(k =>
    s.required.get(k).intersect(tag(b.tags,k)).size() > 0)
  pure def ahead(c: int -> Spec,role: Set[str],x: int,y: int): bool = {
    val a = c.get(x)
    val b = c.get(y)
    if (a.priority != b.priority) a.priority > b.priority
    else if (a.weight == b.weight) x < y
    else if (role.contains("heavy")) a.weight > b.weight
    else if (role.contains("light")) a.weight < b.weight
    else x < y
  }
  pure def front(c: int -> Spec,role: Set[str],pool: Set[int]): int =
    pool.fold(0, (best,k) => if (best == 0) k else if (ahead(c,role,k,best)) k else best)
  pure def chooseNext(c: int -> Spec,role: Set[str],p: Plan): Plan = {
    val x = front(c,role,p.todo)
    if (x == 0 or p.blocked) p else {
      val cost = c.get(x).weight
      val rest = p.todo.exclude(Set(x))
      if (cost <= p.left)
        { ...p, chosen: p.chosen.union(Set(x)), left: p.left-cost, todo: rest }
      else { ...p, blocked: not(role.contains("light")), todo: rest }
    }
  }
  pure def eligible(c: int -> Spec,m: Books,b: Bid,n: int): Set[int] =
    c.keys().filter(i => {
      val j = expire(m.get(i),n)
      available(j,n) and matchTags(c.get(i),b) and c.get(i).weight <= b.capacity and
        (j.latest.token == 0 or not(b.held.contains(j.latest.eid)))
    })
  pure def selectJobs(c: int -> Spec,m: Books,b: Bid,n: int): Set[int] = {
    val pool = eligible(c,m,b,n)
    val initial = { chosen: Set(), left: b.slots, blocked: false, todo: pool }
    pool.fold(initial,(p,_) => chooseNext(c,tag(b.tags,"role"),p)).chosen
  }
  pure def ownsHeld(m: Books,b: Bid): bool = b.held.forall(e => m.keys().exists(i =>
    rows(m.get(i)).select(a => a.eid == e and a.owner == b.worker).length() > 0))
  pure def batch(c: int -> Spec,m: Books,b: Bid,n: int,t: int): Transaction = {
    val ok = wellFormed(b) and (b.socket and ownsHeld(m,b))
    val winners = if (ok) selectJobs(c,m,b,n) else Set()
    { targets: winners, atTime: n, admitted: ok, first: t,
      sources: winners.mapBy(i => if (m.get(i).phase == Publishing) handoff(m.get(i).latest) else emptyAttempt.recovery),
      msg: { ...request(Claim,b.worker,0), valid: wellFormed(b), socket: b.socket, held: b.held } }
  }
  pure def single(m: Books,i: int,r: Request,n: int,t: int): Transaction =
    { targets: Set(i), sources: Map(), msg: r, admitted: gate(m.get(i),r) == "pass", atTime: n, first: t }
  pure def tokenFor(x: Transaction,i: int): int = x.first+2*x.targets.filter(j => j < i).size()
  pure def affected(j: Job,x: Transaction,i: int,l: int): Job =
    if (not(x.admitted)) j
    else if (x.targets.contains(i)) transact(j,x.msg,x.atTime,tokenFor(x,i),x.atTime+l)
    else if (x.msg.op == Claim) expire(j,x.atTime) else j
  pure def applyAll(ids: Set[int],m: Books,x: Transaction,l: int): Books =
    ids.mapBy(i => affected(m.get(i),x,i,l))
  pure val noneBid: Bid = { worker: 0, capacity: 0, slots: 0, tags: Map(), held: Set(), socket: false }
  pure val idle: Transaction =
    { targets: Set(), sources: Map(), msg: request(Inspect,0,0), admitted: false, atTime: 0, first: 0 }
  pure def weightOf(c: int -> Spec,ids: Set[int]): int = ids.fold(0,(a,i) => a+c.get(i).weight)
  pure def rankedBefore(c: int -> Spec,role: Set[str],ids: Set[int],i: int): Set[int] =
    ids.filter(k => ahead(c,role,k,i))
  pure def atHead(catalogue: int -> Spec,priorBooks: Books,b: Bid,n: int,x: Transaction,i: int,w: int): bool = {
    val role = tag(b.tags,"role")
    val pool = eligible(catalogue,priorBooks,b,n)
    x.msg.op == Claim and x.admitted and b.worker == w and not(role.contains("light")) and
      pool.contains(i) and rankedBefore(catalogue,role,pool,i) == Set()
  }
  action init = {
    val first = catalog.keys().fold(0,(m,i) => if (m > i) m else i)+1
    all {
      duration > 0, catalog.keys().forall(i => i > 0 and catalog.get(i).weight >= 1),
      books' = catalog.keys().mapBy(_ => fresh), previous' = catalog.keys().mapBy(_ => fresh),
      nextId' = first, tx' = { ...idle, first: first },
      clock' = 0, bid' = noneBid, gotAnswer' = false
    }
  }
  action process(x: Transaction,b: Bid,d: bool): bool = all {
    previous' = books, books' = applyAll(catalog.keys(),books,x,duration),
    nextId' = if (x.msg.op == Claim) nextId+2*x.targets.size() else nextId,
    clock' = x.atTime, tx' = x, bid' = b, gotAnswer' = d
  }
  action acquire(b: Bid,n: int,d: bool): bool = all {
    n >= clock,
    process(batch(catalog,books,b,n,nextId),b,d)
  }
  action serve(i: int,r: Request,n: int): bool = all {
    n >= clock, r.op != Claim, catalog.keys().contains(i),
    process(single(books,i,r,n,nextId),noneBid,true)
  }
  action pull = {
    nondet b = offers.oneOf()
    nondet d = Bool.oneOf()
    nondet dt = Set(0,1,duration).oneOf()
    acquire(b,clock+dt,d)
  }
  action update = {
    nondet i = catalog.keys().oneOf()
    nondet o = Set(Start,Renew,Cancel,Publish,Pushed,Published,Finish,Upload,Read,Inspect,Delete).oneOf()
    nondet dt = Set(0,1,duration).oneOf()
    val a = books.get(i).latest
    serve(i,request(o,a.owner,a.token),clock+dt)
  }
  action step = any { pull, update }
  val reply = if (not(tx.msg.valid)) "bad_request"
    else if (not(tx.msg.socket)) "not_connected"
    else if (not(tx.admitted)) "no_such_execution"
    else if (tx.targets.size() == 0) "empty" else "ok"

  invariant allocationCursor = nextId == tx.first + (if (tx.msg.op == Claim) 2*tx.targets.size() else 0)
  invariant fleetBounds = catalog.keys().forall(i =>
    rows(books.get(i)).select(a => a.release == Live).length() <= 1 and
    rows(books.get(i)).select(a => active(a,clock)).length() <= 1 and
    books.get(i).settlements <= 1 and
    (terminal(previous.get(i).phase) implies books.get(i) == previous.get(i)))
  invariant frame = catalog.keys().forall(i =>
    (not(tx.admitted) implies books.get(i) == previous.get(i)) and
    ((tx.admitted and not(tx.targets.contains(i))) implies
      books.get(i) == (if (tx.msg.op == Claim) expire(previous.get(i),tx.atTime) else previous.get(i))) and
    ((tx.admitted and tx.targets.contains(i)) implies
      books.get(i) == transact(previous.get(i),tx.msg,tx.atTime,tokenFor(tx,i),tx.atTime+duration)))
  // Independent prefix cost: a job may see only grants that outrank it.
  pure def fitsPrefix(c: int -> Spec,role: Set[str],pool: Set[int],won: Set[int],slots: int,i: int): bool = and {
    role.contains("light") or pool.forall(k => ahead(c,role,k,i) implies won.contains(k)),
    weightOf(c,rankedBefore(c,role,won,i))+c.get(i).weight <= slots
  }
  invariant ordered = (tx.msg.op == Claim and tx.admitted) implies {
    val pool = eligible(catalog,previous,bid,clock)
    pool.forall(i => tx.targets.contains(i) iff fitsPrefix(catalog,tag(bid.tags,"role"),pool,tx.targets,bid.slots,i))
  }
  invariant awards = tx.msg.op == Claim implies and {
    (tx.admitted iff (wellFormed(bid) and (bid.socket and ownsHeld(previous,bid)))),
    (not(tx.admitted) implies tx.targets == Set()),
    (tx.admitted implies weightOf(catalog,tx.targets) <= bid.slots),
    tx.targets.forall(i => and {
      catalog.keys().contains(i), catalog.get(i).weight <= bid.capacity,
      matchTags(catalog.get(i),bid),
      previous.get(i).latest.token == 0 or not(bid.held.contains(previous.get(i).latest.eid)),
      books.get(i).latest.owner == bid.worker, books.get(i).latest.deadline == clock+duration,
      books.get(i).latest.release == Live })
  }
  // A matching worker eventually processes a claim after higher-ranked
  // competition drains and enough slots have become free. Not a time bound.
  pure def opportunityFor(c: int -> Spec,m: Books,b: Bid,n: int,i: int): bool =
    c.get(i).weight <= b.slots and rankedBefore(c,tag(b.tags,"role"),eligible(c,m,b,n),i) == Set()
  val opportunity = tx.msg.op == Claim and tx.admitted and not(tag(bid.tags,"role").contains("light")) and
    eligible(catalog,previous,bid,clock).exists(i => opportunityFor(catalog,previous,bid,clock,i))
  val headWon = tx.msg.op == Claim and eligible(catalog,previous,bid,clock).exists(i =>
    opportunityFor(catalog,previous,bid,clock,i) and tx.targets.contains(i))
  invariant headAward = opportunity implies headWon
  def headClaim(i: int,w: int): bool = atHead(catalog,previous,bid,clock,tx,i,w)
  val watched = catalog.keys().contains(focus.job) and headClaim(focus.job,focus.worker)
  val won = watched and tx.targets.contains(focus.job)
  // The environment eventually supplies enough free slots on a matching
  // head claim. No selection, lease, or monotonicity of free slots is assumed.
  val room = watched and bid.slots >= catalog.get(focus.job).weight
  temporal releases = always(watched implies eventually(room))
  temporal releasedSlotsProgress = releases implies always(watched implies eventually(won))
  // A blocked head must later receive a live lease on this worker, not just appear in a selection.
  temporal heavyProgress = releases implies always((watched and not(won)) implies eventually(
    won and books.get(focus.job).latest.owner == focus.worker and books.get(focus.job).latest.release == Live))
  invariant headDecision = catalog.keys().forall(i => headClaim(i,bid.worker) implies
    (if (catalog.get(i).weight <= bid.slots) tx.targets.contains(i) else tx.targets == Set()))
}
