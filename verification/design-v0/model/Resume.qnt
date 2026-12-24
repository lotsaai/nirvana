// Worker side of §5.15. q is the parent.finalData of an answered question.
// files maps source execution IDs to the session identity in a whole R2 object.
module Resume {
  import Protocol.* from "./Protocol"
  export Protocol.*
  const q: Publication
  const replyId: int
  const text: int
  const files: int -> int
  const agents: Set[int]
  const life: int
  const claimant: int
  type Local = { stopping: bool, token: int, tip: int, online: bool, confirmed: bool, base: int, file: int, harness: int,
                 session: int, entries: List[(int,int)], recorded: bool }
  var child: Job
  var local: Local
  var clock: int
  var code: str
  var input: Request
  pure val initial: Local = { stopping: false, token: 0, tip: 0, online: true, confirmed: false, base: 0, file: 0, harness: 0,
    session: 0, entries: List(), recorded: false }
  action init = all {
    life > 0, replyId > 0, q.origin > 0, q.harness > 0, q.session > 0, q.commitId > 0,
    q.reason == InputRequired, child' = { ...fresh, source: q.origin, targetPr: q.pr },
    local' = initial, clock' = 0, code' = "init", input' = request(Inspect,0,0)
  }
  val valid = not(local.stopping) and local.online and local.confirmed and local.token == child.latest.token and active(child.latest,clock)
  action perform(label: str,x: Local): bool = all {
    local' = x, child' = child, clock' = clock, code' = label, input' = input
  }
  action acquire = {
    val r = request(Claim,claimant,0)
    val token = if (child.latest.token == 0) replyId+2 else child.latest.token+2
    all {
      child.phase == Queued, not(local.confirmed), agents.contains(q.harness), local.online,
      child' = transact(child,r,clock,token,clock+life),
      local' = { ...initial, token: token, tip: local.tip, confirmed: true }, clock' = clock, input' = r, code' = "claimed"
    }
  }
  action advanceBranch(k: int): bool = all {
    q.branch != 0, child.latest.token == 0, k > q.commitId,
    perform("branch",{ ...local, tip: k })
  }
  action takeover = {
    val r = request(Claim,claimant+1,0)
    val j = transact(child,r,clock,child.latest.token+2,clock+life)
    all {
      child.latest.owner == claimant, child.latest.token > 0, j.latest.token != child.latest.token,
      child' = j, local' = local, input' = r, clock' = clock, code' = "takeover"
    }
  }
  action cancel = {
    val r = request(Cancel,0,0)
    all {
      valid, child' = transact(child,r,clock,0,clock+life), input' = r,
      local' = local, clock' = clock, code' = "cancel"
    }
  }
  action createWorkspace = all {
    valid, local.base == 0,
    perform("base",{ ...local, base: q.commitId })
  }
  action read(w: int,eid: int): bool = {
    val r = { ...request(Read,w,local.token), eid: eid }
    val a = respond(view(child,r,clock),r,clock)
    val ok = a.code == "ok" and files.keys().contains(eid)
    all {
      local.online, local.confirmed, local.base != 0,
      child' = transact(child,r,clock,0,clock+life), input' = r, clock' = clock,
      code' = if (ok) "file" else if (a.code == "ok") "unavailable" else a.code,
      local' = if (ok) { ...local, file: eid }
        else if (a.code == "lease_expired" or a.code == "stale_lease")
          { ...local, confirmed: false } else local
    }
  }
  action restore(agent: int): bool = all {
    valid, local.base != 0, local.file != 0, agents.contains(agent), agent == q.harness,
    files.get(local.file) == q.session, not(local.recorded),
    perform("resume",{ ...local, harness: agent, session: files.get(local.file) })
  }
  // Durable harness history and the worker.db marker are distinct effects.
  action answer = all {
    valid, local.session != 0, not(local.recorded),
    perform("answer",{ ...local, entries: if (local.entries.select(e => e._1 == replyId).length() > 0)
      local.entries else local.entries.append((replyId,text)) })
  }
  action mark = all {
    valid, local.entries.length() > 0, not(local.recorded),
    perform("mark",{ ...local, recorded: true })
  }
  action crash = all {
    local.online, child.latest.token > 0,
    perform("crash",{ ...local, online: false, confirmed: false })
  }
  action confirm = {
    val r = request(Renew,claimant,local.token)
    val a = respond(view(child,r,clock),r,clock)
    all {
      not(valid), child.latest.token > 0, clock' = clock,
      child' = transact(child,r,clock,0,clock+life), input' = r, code' = a.code,
      local' = { ...local, online: true, stopping: a.code == "cancelling",
        confirmed: a.code == "renewed" or a.code == "cancelling" }
    }
  }
  action reportStart = {
    val r = { ...request(Start,claimant,child.latest.token), agent: local.harness, sid: local.session, workspaceBase: local.base }
    all {
      valid, local.recorded, child.phase == Leased,
      child' = transact(child,r,clock,0,clock+life), clock' = clock,
      input' = r, code' = "started", local' = local
    }
  }
  action tick = all { clock' = clock+1, child' = child, local' = local, code' = "time", input' = input }
  action download = {
    nondet w = Set(claimant,claimant+1).oneOf()
    nondet e = Set(q.origin,q.origin+1).oneOf()
    read(w,e)
  }
  action step = any { tick, acquire, takeover, cancel, createWorkspace, download, restore(q.harness),
                      answer, mark, crash, confirm, reportStart }
  pure def nextId(last: (int,bool),a: Attempt): (int,bool) =
    (a.eid,last._2 and a.eid == a.token+1 and a.token > last._1)
  invariant freshAttempts = rows(child).foldl((replyId,true),nextId)._2
  val indexedAttempts = rows(child).indices().forall(i => {
    val a = rows(child)[i]
    a.eid == a.token+1 and a.token > replyId and
      (i == 0 or rows(child)[i-1].eid < a.token)
  })
  invariant readAuth = code == "file" implies (input.worker == claimant and input.eid == q.origin and
    input.token == child.latest.token and child.latest.owner == claimant and active(child.latest,clock))
  invariant sameSession = (local.session != 0 implies and {
    local.base == q.commitId, local.file == q.origin, local.session == q.session, local.harness == q.harness })
  invariant once = local.entries.length() <= 1 and
    (local.recorded implies local.entries == List((replyId,text)))
  invariant continues = child.phase == Running implies (local.recorded and child.latest.agent == q.harness and
    child.latest.sid == q.session and local.entries == List((replyId,text)))
  val resumed = child.phase == Running
  val refused = code == "no_such_execution"
}
