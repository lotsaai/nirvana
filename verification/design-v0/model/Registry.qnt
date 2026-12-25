// Global PR projection for all job-creating calls (including reply and
// resume-again). A job's reservation is held from creation until its end.
// Untargeted jobs use 0. The terminal transition or a delete clears the
// reservation, while a terminal job retains its key.
module Registry {
  const targets: Set[int]
  const supplied: Set[int]
  // Nonzero keys are opaque. This projection observes the original target, not the PR opened later.
  type Creation = { id: int, target: int }
  type Index = { slots: int -> int, lookup: int -> Creation, last: int, claimed: Set[int] }
  type Result = { code: str, id: int }
  var index: Index
  var prev: Index
  var answer: Result
  var askedPR: int
  var askedKey: int
  var delivered: bool
  pure val emptyIndex: Index = { slots: Map(), lookup: Map(), last: 0, claimed: Set() }
  pure def response(c: str,i: int): Result = { code: c, id: i }
  pure def absent(m: int -> int,p: int): bool = m.keys().forall(j => m.get(j) != p)
  pure def lookup(s: Index,p: int,k: int): Result =
    if (k != 0 and s.lookup.keys().contains(k)) {
      val original = s.lookup.get(k)
      if (original.target == p) response("repeat",original.id) else response("refused",0)
    }
    else if (p != 0 and not(absent(s.slots,p)))
      response("busy",s.slots.keys().filter(j => s.slots.get(j) == p).fold(0,(_,j) => j))
    else response("created",s.last+1)
  pure def create(s: Index,p: int,k: int): Index = {
    val a = lookup(s,p,k)
    if (a.code == "created") {
      ...s, slots: s.slots.put(a.id,p), last: a.id,
      lookup: if (k == 0) s.lookup else s.lookup.put(k,{ id: a.id, target: p })
    } else s
  }
  action init = all {
    index' = emptyIndex, prev' = emptyIndex, answer' = response("init",0),
    askedKey' = 0, askedPR' = 0, delivered' = false
  }
  action submit(p: int,k: int,ok: bool): bool = all {
    index' = create(index,p,k), prev' = index, delivered' = ok,
    askedKey' = k, askedPR' = p, answer' = lookup(index,p,k)
  }
  action endJob(i: int,deleted: bool): bool = all {
    index.slots.keys().contains(i), not(index.claimed.contains(i)),
    index' = { ...index, slots: index.slots.put(i,0),
      claimed: index.claimed.union(Set(i)),
      lookup: if (deleted)
        index.lookup.keys().filter(k => index.lookup.get(k).id != i).mapBy(k => index.lookup.get(k))
        else index.lookup },
    prev' = index, delivered' = true, askedKey' = 0, askedPR' = 0, answer' = response("ended",i)
  }
  action openPR(i: int,p: int): bool = all {
    p != 0, index.slots.keys().contains(i), not(index.claimed.contains(i)),
    index.slots.get(i) == 0, absent(index.slots,p),
    index' = { ...index, slots: index.slots.put(i,p) }, prev' = index,
    delivered' = true, askedKey' = 0, askedPR' = p, answer' = response("opened",i)
  }
  action publish = {
    nondet i = index.slots.keys().oneOf()
    nondet p = targets.oneOf()
    openPR(i,p)
  }
  action request = {
    nondet p = targets.oneOf()
    nondet k = supplied.oneOf()
    nondet ok = Bool.oneOf()
    submit(p,k,ok)
  }
  action release = {
    nondet i = index.slots.keys().oneOf()
    nondet d = Bool.oneOf()
    endJob(i,d)
  }
  action step = any { request,release,publish }
  invariant singlePR = index.slots.keys().forall(i => index.slots.keys().forall(j =>
    (index.slots.get(i) != 0 and index.slots.get(i) == index.slots.get(j)) implies i == j))
  invariant keyFirst = (askedKey != 0 and prev.lookup.keys().contains(askedKey)) implies
    (index == prev and
      (prev.lookup.get(askedKey).target == askedPR implies answer == response("repeat",prev.lookup.get(askedKey).id)) and
      (prev.lookup.get(askedKey).target != askedPR implies answer == response("refused",0)))
  invariant namesConflict = (answer.code == "busy") implies
    (index == prev and index.slots.get(answer.id) == askedPR and askedPR != 0)
  invariant freshOrder = (answer.code == "created") implies
    (answer.id > prev.last and index.slots.get(answer.id) == askedPR)
  val duplicateUnkeyed = askedKey == 0 and askedPR == 0 and answer.code == "created" and index.last > 1
}
