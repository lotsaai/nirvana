// Project on one question, its reply and the sequence of jobs from this reply.
// Any number of other jobs for this same PR compete through their active id.
module Questions {
  import Protocol.* from "./Protocol"
  export Protocol.*
  const life: int
  const people: Set[int]
  type Admin = Reply | Again | Reserve | Clear
  type Thread = {
    parent: Job, child: Job, childId: int, link: int, settings: int, childSettings: int,
    replies: int, replyId: int, replyText: int, births: int, competing: int, supply: int,
    harness: int, session: int, base: int, branch: int, keys: int -> int
  }
  type ReplyResult = { code: str, id: int }
  var thread: Thread
  var old: Thread
  var event: str
  var method: Admin
  var key: int
  var result: ReplyResult
  var time: int

  pure val startThread: Thread = {
    parent: fresh, child: fresh, childId: 0, link: 0, settings: 1, childSettings: 0,
    replies: 0, replyId: 0, replyText: 0, births: 0, competing: 0, supply: 2,
    harness: 0, session: 0, base: 0, branch: 0, keys: Map()
  }
  pure def response(c: str,i: int): ReplyResult = { code: c, id: i }
  pure def occupied(s: Thread): bool = s.childId != 0 and not(terminal(s.child.phase))
  pure def decideAdmin(s: Thread,m: Admin,k: int): ReplyResult =
    if (m == Clear) response("clear",0)
    else if (k != 0 and s.keys.keys().contains(k)) response("repeat",s.keys.get(k))
    else if (not(s.parent.comment)) response("missing",0)
    else if (m == Reply and s.replies != 0) response("answered",0)
    else if (m == Again and (s.replies == 0 or (s.childId != 0 and
       s.child.phase != Ended(Failed) and s.child.phase != Ended(Cancelled)))) response("ineligible",0)
    else if (s.parent.finalData.branch != 0 and s.competing != 0) response("busy",s.competing)
    else if (s.parent.finalData.branch != 0 and occupied(s)) response("busy",s.childId)
    else if (m == Reserve) response("reserved",s.supply)
    else response("created",if (m == Reply) s.supply+1 else s.supply)

  pure def create(s: Thread,m: Admin,k: int,text: int): Thread = {
    val q = s.parent.finalData
    val first = m == Reply
    val id = if (first) s.supply+1 else s.supply
    val rid = if (first) s.supply else s.replyId
    { ...s, replies: if (first) s.replies+1 else s.replies, replyId: rid,
      replyText: if (first) text else s.replyText, childId: id, link: rid, childSettings: s.settings,
      births: s.births+1, supply: id+1, child: { ...fresh, source: q.origin },
      harness: q.harness, session: q.session, base: q.commitId, branch: q.branch,
      keys: if (k == 0) s.keys else s.keys.put(k,id) }
  }
  pure def administer(s: Thread,m: Admin,k: int,text: int): Thread = {
    val a = decideAdmin(s,m,k)
    if (a.code == "clear") { ...s, competing: 0 }
    else if (a.code == "reserved") { ...s, competing: a.id, supply: s.supply+1 }
    else if (a.code == "created") create(s,m,k,text)
    else s
  }
  // Deleting the latest unclaimed continuation drops its key. Every
  // predecessor (if any) had to fail or be cancelled to allow this birth.
  pure def revise(s: Thread,isParent: bool,r: Request,n: int,l: int): Thread = {
    val j = if (isParent) s.parent else s.child
    val updated = transact(j,r,n,s.supply,n+l)
    val supply = if (updated.latest.token != j.latest.token) s.supply+2 else s.supply
    if (isParent) { ...s, parent: updated, supply: supply }
    else if (updated.phase == Removed)
      { ...s, childId: 0, child: updated,
        keys: s.keys.keys().filter(k => s.keys.get(k) != s.childId).mapBy(k => s.keys.get(k)) }
    else { ...s, child: updated, supply: supply }
  }
  action init = all {
    life > 0, thread' = startThread, old' = startThread, event' = "init",
    time' = 0, method' = Reply, key' = 0, result' = response("init",0)
  }
  action submit(m: Admin,k: int,text: int): bool = all {
    thread' = administer(thread,m,k,text), old' = thread, method' = m, key' = k,
    result' = decideAdmin(thread,m,k), time' = time, event' = "admin"
  }
  action advance(isParent: bool,r: Request,n: int): bool = all {
    n >= time, isParent or thread.childId != 0,
    thread' = revise(thread,isParent,r,n,life), old' = thread, method' = Reply, key' = 0,
    time' = n, event' = "api", result' = response("api",0)
  }
  action adminCall = {
    nondet m = Set(Reply,Again,Reserve,Clear).oneOf()
    nondet k = Set(0,1,2,thread.supply).oneOf()
    submit(m,k,k+7)
  }
  action work = {
    nondet w = people.oneOf()
    nondet why = Set(Completed,Failed,InputRequired,Cancelled).oneOf()
    nondet op = Set(Claim,Cancel,Finish,Delete,Start,Publish,Renew).oneOf()
    nondet dt = Set(0,1,life).oneOf()
    nondet branch = Set(0,8).oneOf()
    val parent = not(thread.parent.comment)
    val a = if (parent) thread.parent.latest else thread.child.latest
    val q = { ...blank, origin: a.eid, session: 99, harness: 1, commitId: 30, branch: branch, reason: why }
    advance(parent,{ ...request(op,w,a.token), data: q, outcome: why },time+dt)
  }
  action step = any { adminCall, work }

  invariant firstRule = (event == "admin" and method == Reply and
    (key == 0 or not(old.keys.keys().contains(key)))) implies (
      thread.replies == old.replies+1 iff (old.parent.comment and old.replies == 0 and
        (old.parent.finalData.branch == 0 or old.competing == 0)))
  invariant oneReply = thread.replies <= 1
  invariant atomicReply = (thread.replies != old.replies) implies and {
    old.replies == 0, old.parent.comment, thread.replies == 1,
    thread.births == old.births+1, thread.link == thread.replyId,
    thread.child.phase == Queued, thread.childId == result.id, method == Reply
  }
  invariant resumeRule = (event == "admin" and method == Again and
    (key == 0 or not(old.keys.keys().contains(key)))) implies (
      thread.births == old.births+1 iff
      (old.parent.comment and old.replies != 0 and
       (old.childId == 0 or old.child.phase == Ended(Cancelled) or old.child.phase == Ended(Failed)) and
       (old.parent.finalData.branch == 0 or old.competing == 0)))
  invariant replyLink = (thread.births > 0) implies
    (thread.replies == 1 and thread.link == thread.replyId)
  invariant prExclusive = thread.parent.finalData.branch == 0 or
    not(occupied(thread) and thread.competing != 0)
  val inherited = thread.childId != 0 implies and {
    thread.parent.phase == Ended(InputRequired), thread.childSettings == thread.settings,
    thread.child.source == thread.parent.finalData.origin,
    thread.base == thread.parent.finalData.commitId, thread.branch == thread.parent.finalData.branch,
    thread.harness == thread.parent.finalData.harness, thread.session == thread.parent.finalData.session
  }
  val keyed = result.code == "repeat" implies thread == old
  val answeredTwice = result.code == "answered"
  val repeated = result.code == "repeat"
  val issued = thread.replies == 1
  val reissued = thread.births > 1
}
