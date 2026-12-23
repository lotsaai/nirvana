module Dispatch {
  import Protocol.* from "./Protocol"
  export Protocol.*
  type Tags = str -> Set[str]
  type Spec = { weight: int, priority: int, required: Tags }
  type Bid = { worker: int, slots: int, capacity: int, tags: Tags, held: Set[int], socket: bool }
  type Plan = { chosen: Set[int], left: int, blocked: bool, todo: Set[int] }
  type Books = int -> Job
  // One admission decision and time for the entire transaction.
  type Transaction = { targets: Set[int], msg: Request, admitted: bool, atTime: int, first: int }
  const catalog: int -> Spec
  const offers: Set[Bid]
  const duration: int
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
  pure def chooseNext(c: int -> Spec,role: Set[str],p: Plan): Plan = {
    val x = p.todo.fold(0, (best,k) =>
      if (best == 0) k else if (ahead(c,role,k,best)) k else best)
    if (x == 0 or p.blocked) p else {
      val cost = c.get(x).weight
      val rest = p.todo.exclude(Set(x))
      if (cost <= p.left)
        { ...p, chosen: p.chosen.union(Set(x)), left: p.left-cost, todo: rest }
      else { ...p, blocked: not(role.contains("light")), todo: rest }
    }
  }
  pure def selectJobs(c: int -> Spec,m: Books,b: Bid,n: int): Set[int] = {
    val eligible = c.keys().filter(i => {
      val j = expire(m.get(i),n)
      available(j,n) and matchTags(c.get(i),b) and c.get(i).weight <= b.capacity and
        (j.latest.token == 0 or not(b.held.contains(j.latest.eid)))
    })
    val initial = { chosen: Set(), left: b.slots, blocked: false, todo: eligible }
    eligible.fold(initial,(p,_) => chooseNext(c,tag(b.tags,"role"),p)).chosen
  }
  pure def batch(c: int -> Spec,m: Books,b: Bid,n: int,t: int): Transaction = {
    val ok = wellFormed(b) and b.socket
    { targets: if (ok) selectJobs(c,m,b,n) else Set(), atTime: n, admitted: ok, first: t,
      msg: { ...request(Claim,b.worker,0), valid: wellFormed(b), socket: b.socket, held: b.held } }
  }
  pure def single(m: Books,i: int,r: Request,n: int,t: int): Transaction =
    { targets: Set(i), msg: r, admitted: gate(m.get(i),r) == "pass", atTime: n, first: t }
  pure def tokenFor(x: Transaction,i: int): int = x.first+2*x.targets.filter(j => j < i).size()
  pure def affected(j: Job,x: Transaction,i: int,l: int): Job =
    if (not(x.admitted)) j
    else if (x.targets.contains(i)) transact(j,x.msg,x.atTime,tokenFor(x,i),x.atTime+l)
    else if (x.msg.op == Claim) expire(j,x.atTime) else j
  pure def applyAll(ids: Set[int],m: Books,x: Transaction,l: int): Books =
    ids.mapBy(i => affected(m.get(i),x,i,l))
  pure val noneBid: Bid = { worker: 0, capacity: 0, slots: 0, tags: Map(), held: Set(), socket: false }
  pure val idle: Transaction =
    { targets: Set(), msg: request(Inspect,0,0), admitted: false, atTime: 0, first: 0 }
  action init = all {
    duration > 0, catalog.keys().forall(i => i > 0 and catalog.get(i).weight >= 1),
    books' = catalog.keys().mapBy(_ => fresh), previous' = catalog.keys().mapBy(_ => fresh),
    nextId' = catalog.keys().fold(0,(m,i) => if (m > i) m else i)+1,
    tx' = idle, clock' = 0, bid' = noneBid, gotAnswer' = false
  }
  action process(x: Transaction,b: Bid,d: bool): bool = all {
    previous' = books, books' = applyAll(catalog.keys(),books,x,duration),
    nextId' = if (x.msg.op == Claim) nextId+2*x.targets.size() else nextId,
    clock' = x.atTime, tx' = x, bid' = b, gotAnswer' = d
  }
  action acquire(b: Bid,n: int,d: bool): bool = all {
    n >= clock, process(batch(catalog,books,b,n,nextId),b,d)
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
    nondet o = Set(Start,Renew,Cancel,Publish,Finish,Upload,Read,Inspect,Delete).oneOf()
    nondet dt = Set(0,1,duration).oneOf()
    val a = books.get(i).latest
    serve(i,request(o,a.owner,a.token),clock+dt)
  }
  action step = any { pull, update }
  val reply = if (not(tx.msg.valid)) "bad_request"
    else if (not(tx.msg.socket)) "not_connected"
    else if (tx.targets.size() == 0) "empty" else "ok"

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
}
