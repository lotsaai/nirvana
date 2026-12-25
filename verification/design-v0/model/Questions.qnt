// Project on one question, its reply and the sequence of jobs from this reply.
// Any number of other jobs for this same PR compete through their active id.
module Questions {
  import Protocol.* from "./Protocol"
  export Protocol.*
  const life: int
  const people: Set[int]
  type Admin = Reply | Again | Reserve | Clear
  type Creation = { id: int, operation: Admin, origin: int, text: int }
  type Thread = {
    objects: Set[int], parent: Job, child: Job, childId: int, link: int, settings: int, childSettings: int,
    replies: int, replyId: int, replyText: int, births: int, competing: int, supply: int,
    childAgents: Set[int], harness: int, session: int, base: int, branch: int, keys: int -> Creation
  }
  type ReplyResult = { code: str, id: int }
  var thread: Thread
  var old: Thread
  var event: str
  var method: Admin
  var key: int
  var submittedText: int
  var result: ReplyResult
  var time: int

  pure val startThread: Thread = {
    objects: Set(), parent: fresh, child: fresh, childId: 0, link: 0, settings: 1, childSettings: 0,
    replies: 0, replyId: 0, replyText: 0, births: 0, competing: 0, supply: 2,
    childAgents: Set(), harness: 0, session: 0, base: 0, branch: 0, keys: Map()
  }
  pure def response(c: str,i: int): ReplyResult = { code: c, id: i }
  pure def occupied(s: Thread): bool = s.childId != 0 and not(terminal(s.child.phase))
  pure def decideAdmin(s: Thread,m: Admin,k: int,text: int): ReplyResult =
    if (m == Clear) response("clear",0)
    else if (k != 0 and s.keys.keys().contains(k)) {
      val original = s.keys.get(k)
      if (original.operation == m and original.origin == s.parent.finalData.origin and original.text == text)
        response("repeat",original.id) else response("refused",0)
    }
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
      births: s.births+1, supply: id+1, child: { ...fresh, source: q.origin, targetPr: q.pr },
      childAgents: Set(q.harness), harness: q.harness, session: q.session, base: q.commitId, branch: q.branch,
      keys: if (k == 0) s.keys else s.keys.put(k,{ id: id, operation: m, origin: q.origin, text: text }) }
  }
  pure def administer(s: Thread,m: Admin,k: int,text: int): Thread = {
    val a = decideAdmin(s,m,k,text)
    if (a.code == "clear") { ...s, competing: 0 }
    else if (a.code == "reserved") { ...s, competing: a.id, supply: s.supply+1 }
    else if (a.code == "created") create(s,m,k,text)
    else s
  }
  // Deleting the latest unclaimed continuation drops its key. Every
  // predecessor (if any) had to fail or be cancelled to allow this birth.
  pure def revise(s: Thread,isParent: bool,r: Request,n: int,l: int): Thread = {
    val j = if (isParent) s.parent else s.child
    val msg = withStorageFor(j,if (isParent) r else { ...r, acceptedAgent: r.acceptedAgent and s.childAgents.contains(r.agent) },s.objects)
    val updated = transact(j,msg,n,s.supply,n+l)
    val objects = if (r.op == Upload and respond(view(j,msg,n),msg,n).code == "ok")
      s.objects.union(Set(r.eid)) else s.objects
    val supply = if (updated.latest.token != j.latest.token) s.supply+2 else s.supply
    if (isParent) { ...s, objects: objects, parent: updated, supply: supply }
    else if (updated.phase == Removed)
      { ...s, childId: 0, child: updated,
        keys: s.keys.keys().filter(k => s.keys.get(k).id != s.childId).mapBy(k => s.keys.get(k)) }
    else { ...s, objects: objects, child: updated, supply: supply }
  }
  action init = all {
    life > 0, thread' = startThread, old' = startThread, event' = "init",
    submittedText' = 0,
    time' = 0, method' = Reply, key' = 0, result' = response("init",0)
  }
  action submit(m: Admin,k: int,text: int): bool = all {
    thread' = administer(thread,m,k,text), old' = thread, method' = m, key' = k,
    submittedText' = text,
    result' = decideAdmin(thread,m,k,text), time' = time, event' = "admin"
  }
  pure def handle(s: Thread,isParent: bool,r: Request,n: int,l: int): Thread =
    if (not(isParent) and r.op == Claim and not(s.childAgents.contains(r.agent))) s else revise(s,isParent,r,n,l)
  action advance(isParent: bool,r: Request,n: int): bool = all {
    n >= time, isParent or thread.childId != 0,
    thread' = handle(thread,isParent,r,n,life), old' = thread, method' = Reply, key' = 0,
    submittedText' = 0,
    time' = n, event' = "api", result' = response("api",0)
  }
  action adminCall = {
    nondet m = Set(Reply,Again,Reserve,Clear).oneOf()
    nondet k = Set(0,1,2,3).oneOf()
    nondet text = Set(7,8).oneOf()
    submit(m,if (m == Reply or m == Again) k else 0,if (m == Reply) text else 0)
  }
  // Sample ordered reports alongside arbitrary calls, using the same request generator.
  pure def nextReport(j: Job,objects: Set[int]): Op =
    if (j.phase == Queued) Claim
    else if (j.phase == Leased) Start
    else if (j.phase == Running) Publish
    else if (not(objects.contains(j.latest.eid))) Upload
    else if (j.latest.pushed == unpublished) Pushed
    else if (j.latest.published == unpublished) Published
    else Finish
  action work = {
    val parent = not(thread.parent.comment)
    val j = if (parent) thread.parent else thread.child
    val a = j.latest
    nondet ordered = Bool.oneOf()
    nondet w = (if (ordered and a.token != 0) Set(a.owner) else people).oneOf()
    nondet why = (if (ordered) Set(Completed,InputRequired) else Set(Completed,Failed,InputRequired,Cancelled)).oneOf()
    nondet op = (if (ordered) Set(nextReport(j,thread.objects))
      else Set(Claim,Cancel,Finish,Delete,Start,Publish,Upload,Pushed,Published,Renew)).oneOf()
    nondet dt = (if (ordered) Set(0) else Set(0,1,life)).oneOf()
    nondet harness = (if (ordered) Set(1) else Set(1,2)).oneOf()
    nondet publication = (if (ordered) Set(a.published) else
      Set(unpublished,a.published,{ branch: 8, commitId: if (why == Completed) 0 else 42, pr: 1 })).oneOf()
    val q = if (not(success(why))) blank else { origin: if (why == Completed) completedOrigin(j,a.eid) else a.eid, session: 99, harness: 1, body: 100,
      commitId: if (publication == unpublished and why == InputRequired) j.workspaceBase else publication.commitId,
      branch: publication.branch, pr: publication.pr, reason: why, questionId: if (why == InputRequired) 1 else 0 }
    advance(parent,if (op == Finish) { ...request(op,w,a.token), data: q, outcome: why }
                   else { ...request(op,w,a.token), agent: harness },time+dt)
  }
  // A follow-up is a different request even when the user sends the same answer.
  action followUp = all {
    thread.childId != 0, thread.child.comment, thread.child.phase == Ended(InputRequired),
    thread' = { ...startThread, objects: thread.objects, parent: thread.child, keys: thread.keys, supply: thread.supply,
      settings: thread.childSettings, competing: thread.competing },
    old' = thread, event' = "follow", time' = time, method' = Reply,
    submittedText' = 0,
    key' = 0, result' = response("follow",thread.childId)
  }
  action step = any { adminCall, work, followUp }

  invariant firstRule = (event == "admin" and method == Reply and
    (key == 0 or not(old.keys.keys().contains(key)))) implies (
      thread.replies == old.replies+1 iff (old.parent.comment and old.replies == 0 and
        (old.parent.finalData.branch == 0 or old.competing == 0)))
  invariant oneReply = thread.replies <= 1
  invariant atomicReply = (thread.replies > old.replies) implies and {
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
  invariant inherited = thread.childId != 0 implies and {
    thread.parent.phase == Ended(InputRequired), thread.childSettings == thread.settings,
    thread.child.source == thread.parent.finalData.origin,
    thread.child.targetPr == thread.parent.finalData.pr,
    thread.base == thread.parent.finalData.commitId, thread.branch == thread.parent.finalData.branch,
    thread.harness == thread.parent.finalData.harness, thread.session == thread.parent.finalData.session,
    thread.childAgents == Set(thread.parent.finalData.harness)
  }
  pure def bound(s: Thread,t: Thread,m: Admin,k: int,text: int,r: ReplyResult): bool =
    if (k == 0 or not(s.keys.keys().contains(k)) or m == Clear) true
    else {
      val saved = s.keys.get(k)
      t == s and (if (saved.origin != s.parent.finalData.origin or saved.operation != m or saved.text != text)
        r == response("refused",0) else r == response("repeat",saved.id))
    }
  invariant keyed = (result.code == "repeat" implies thread == old) and
    bound(old,thread,method,key,submittedText,result)
  val answeredTwice = result.code == "answered"
  val repeated = result.code == "repeat"
  val issued = thread.replies == 1
  val reissued = thread.births > 1
}
