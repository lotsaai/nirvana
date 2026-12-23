// Executable composition for one job. Each call touches the same Protocol
// projection used in Ledger, Dispatch and Questions. REST delivery, R2 and
// forge completion have separate steps and failure windows.
module Pipeline {
  import Protocol.* from "./Protocol"
  import Transfer.* from "./Transfer"
  import Runtime.* from "./Runtime"
  export Protocol.*
  export Transfer.*
  export Runtime.*
  const lifetime: int
  const idleLimit: int
  const workerIds: Set[int]
  type Target = { explicit: int, baseBranch: int, defaultBranch: int,
                  existing: bool, originalDraft: bool, questionDraft: bool }
  const target: Target
  type Forge = { head: int, ancestors: Set[int], pr: bool, draft: bool,
                 base: int, body: int, opened: int, flight: bool, pendingCommit: int, sender: int, pushed: int, writer: int }
  type Work = {
    id: int, lease: int, worker: int, stage: str, ws: bool, checkpoint: bool,
    fetched: Set[int], tip: int, workspaceBase: int, saved: Publication,
    agentEnded: bool, startedAck: bool, outcome: Reason, changed: bool,
    data: Publication, ackCommit: int, verified: int, attempts: int, storedResult: bool,
    group: Group, io: Receipt, retryHang: bool
  }
  type Link = { daemon: bool, socket: bool, responsive: bool, confirmed: bool, lost: bool,
                cancel: bool, pending: bool, msg: Request, wire: str, code: str }
  type World = { cp: Job, worker: Work, net: Link, forge: Forge, now: int,
                 r2: int -> int, retired: int -> Work }
  var sys: World
  var prev: World
  var verb: str
  pure val unassigned: Work = {
    id: 0, lease: 0, worker: 0, stage: "new", ws: false, checkpoint: false,
    fetched: Set(), tip: 0, workspaceBase: 0, saved: blank,
    agentEnded: false, startedAck: false, outcome: Failed, changed: false, data: blank,
    ackCommit: 0, verified: 0, attempts: 0, storedResult: false,
    group: quiet, io: initialIO, retryHang: false
  }
  pure val link: Link = { daemon: true, socket: true, responsive: true, confirmed: true, lost: false,
    cancel: false, pending: false, msg: request(Inspect,0,0), wire: "idle", code: "" }
  pure def destination(t: Target): int =
    if (t.explicit != 0) t.explicit else if (t.baseBranch != 0) t.baseBranch else t.defaultBranch
  pure def initial(t: Target): World = {
    cp: fresh, worker: unassigned, net: link, now: 0, r2: Map(), retired: Map(),
    forge: { head: 1, ancestors: Set(1), pr: t.existing, draft: t.originalDraft,
             base: if (t.existing) destination(t) else 0, body: 0, opened: 0, flight: false, pendingCommit: 0, sender: 0, pushed: 0, writer: 0 }
  }
  val w = sys.worker
  val g = w.group
  val f = sys.forge
  val conn = sys.net
  val n = sys.now
  val cp = sys.cp
  pure def connected(c: Link): bool = c.daemon and c.socket and c.responsive and c.confirmed
  val online = connected(conn)
  val mine = cp.latest.token == w.lease and active(cp.latest,n)
  val publishable = online and mine and not(conn.lost)
  val continueWork = conn.daemon and not(conn.lost) and (not(conn.cancel) or w.agentEnded)
  pure def forWork(a: Work,o: Op): Request = { ...request(o,a.worker,a.lease),
    eid: a.id, outcome: a.outcome, data: if (o == Publish and a.stage == "announce") blank else a.data }
  action init = all {
    lifetime > 0, idleLimit > 0, sys' = initial(target), prev' = initial(target), verb' = "init"
  }
  action change(label: str,x: World): bool = all { sys' = x, prev' = sys, verb' = label }
  action save(label: str,x: Work): bool = change(label,{ ...sys, worker: x })
  action channel(label: str,c: Link): bool = change(label,{ ...sys, net: c })
  action elapse(dt: int): bool = all { dt > 0, change("time",{ ...sys, now: n+dt }) }
  // On replacement the lost machine's journal is retained as an inert
  // snapshot. A live former holder's stale handling can be run separately.
  action obtain(who: int): bool = {
    val r = request(Claim,who,0)
    val j = transact(cp,r,n,cp.latest.token+2,n+lifetime)
    all {
      workerIds.contains(who), j.latest.token != cp.latest.token,
      w.id == 0 or (w.worker != who and not(online)) or (conn.lost and idle(g) and not(w.ws)),
      change("obtain",{ ...sys, cp: j, net: link,
        retired: if (w.id == 0) sys.retired else sys.retired.put(w.id,w),
        worker: { ...unassigned, stage: "fetch", saved: j.recorded,
                  worker: who, lease: j.latest.token, id: j.latest.eid } })
    }
  }
  action fetch = all {
    publishable, w.stage == "fetch",
    save("fetch",{ ...w, fetched: f.ancestors, tip: f.head, stage: "check" })
  }
  action prepare = all {
    publishable, w.stage == "check", not(conn.cancel), not(w.fetched.contains(w.saved.commitId)),
    save("prepare",{ ...w, ws: true, workspaceBase: w.tip, stage: "ready" })
  }
  action recoverPush = all {
    publishable, w.stage == "check", w.saved.commitId != 0, w.fetched.contains(w.saved.commitId),
    save("recover",{ ...w, data: w.saved, outcome: w.saved.reason, changed: true,
      stage: "pr", agentEnded: true, io: applyIO(w.io,Seal) })
  }
  action launch = all {
    publishable, not(f.flight), w.stage == "ready", not(conn.cancel), idle(g), w.ws,
    save("launch",{ ...w, stage: "work", group: spawn(n), io: applyIO(w.io,Launch) })
  }
  action session = all {
    w.stage == "work", g.leader, not(w.io.file),
    save("session",{ ...w, io: applyIO(w.io,Session) })
  }
  action output(tool: bool): bool = all {
    g.leader, g.stop == "", save("output",{ ...w, group: progress(g,n,tool) })
  }
  action otherOutput = all {
    g.leader, g.tools, g.stop == "",
    save("otherOutput",{ ...w, group: { ...g, lastOutput: n, resumes: 0 } })
  }
  action undoCreate = all {
    conn.daemon, w.stage == "ready", not(w.io.ran), idle(g),
    save("undo",{ ...w, ws: false, workspaceBase: 0, stage: "check" })
  }
  action status = all { g.leader, change("status",sys) }
  action detect = all {
    continueWork, g.leader, g.stop == "", stalled(g,n,idleLimit),
    save("abort",{ ...w, retryHang: true, group: { ...g,
      stop: if (g.tools and n-g.toolSince >= idleLimit) "tool" else "hang" } })
  }
  action childCrash(reused: bool): bool = all {
    g.leader, g.stop == "",
    save("crash",{ ...w, retryHang: false,
      group: { ...g, leader: false, sameIdentity: not(reused), stop: "crash" } })
  }
  action kill = all {
    conn.daemon, g.stop != "", g.leader,
    save("kill",{ ...w, group: stopGroup(g) })
  }
  action sweep = all {
    conn.daemon, not(g.leader), g.tools, g.stop != "",
    save("sweep",{ ...w, group: { ...g, tools: false } })
  }
  val recovering = Set("hang","tool","crash").contains(g.stop)
  action restartRun = all {
    continueWork, idle(g), recovering, w.stage == "work" or w.stage == "publisher",
    (w.retryHang or (online and mine)), g.resumes < 5, w.io.file,
    (w.stage != "publisher" or publishable),
    save("resume",{ ...w, group: resume(g,n), retryHang: false })
  }
  action exhausted = all {
    continueWork, idle(g), recovering, g.resumes == 5 or not(w.io.file),
    w.retryHang or (online and mine),
    save("exhausted",{ ...w, agentEnded: true, outcome: Failed, stage: "stopping",
      group: { ...g, stop: "failed" } })
  }
  action ended(why: Reason,changes: bool): bool = all {
    w.stage == "work", g.leader, not(conn.lost), why != Cancelled,
    w.io.file or why == Failed,
    save("ended",{ ...w, agentEnded: true, outcome: why, changed: changes,
      stage: "stopping", group: { ...g, stop: "result" } })
  }
  action failedSetup = all {
    continueWork, online, w.stage == "check", not(w.fetched.contains(w.saved.commitId)),
    save("setupFailed",{ ...w, agentEnded: true, outcome: Failed, stage: "stopping" })
  }
  action stopped = all {
    conn.daemon, w.stage == "stopping", idle(g), not(conn.lost),
    save("stopped",{ ...w, io: applyIO(w.io,Seal),
      stage: if (w.outcome == Completed or w.outcome == InputRequired) "announce" else "upload" })
  }

  // The durable queue head is set before sending. It survives all losses.
  val needsStart = w.io.file and not(w.startedAck)
  val nextReport = if (needsStart) Start
    else if (w.stage == "announce" or w.stage == "record") Publish
    else if (w.stage == "upload" and w.io.file and not(w.io.ack)) Upload
    else if (w.stage == "finish" and ready(w.io)) Finish else Inspect
  action enqueue = all {
    conn.daemon, not(conn.pending), not(conn.lost), nextReport != Inspect,
    channel("enqueue",{ ...conn, msg: forWork(w,nextReport), pending: true })
  }
  // The response to an already processed duplicate can be lost before
  // the retained head gets its answer. Later reports cannot overtake it (§4).
  action duplicate = {
    val r = conn.msg
    all {
      conn.wire == "response", conn.pending, report(r.op), online,
      change("duplicate",{ ...sys, cp: transact(cp,r,n,cp.latest.token+2,n+lifetime) })
    }
  }
  action send = all {
    online, conn.wire == "idle", conn.pending,
    channel("send",{ ...conn, wire: "request" })
  }
  action transaction = {
    val r = { ...conn.msg, socket: conn.socket }
    val a = respond(view(cp,r,n),r,n)
    val writing = r.op == Upload and a.code == "ok"
    all {
      conn.wire == "request", conn.responsive,
      change("tx",{ ...sys, cp: transact(cp,r,n,cp.latest.token+2,n+lifetime),
        worker: if (writing) { ...w, io: applyIO(w.io,Authorise) }
                else if (a.change == Settle) { ...w, io: applyIO(w.io,Accept) } else w,
        net: { ...conn, wire: if (writing) "r2" else "response", code: a.code } })
    }
  }
  action writeR2 = all {
    conn.wire == "r2", w.io.authorised,
    change("write",{ ...sys, r2: sys.r2.put(w.id,w.id),
      worker: { ...w, io: applyIO(w.io,Write) }, net: { ...conn, wire: "response" } })
  }
  action retryableFailure = all {
    conn.wire != "idle",
    change("lost",{ ...sys, net: { ...conn, wire: "idle", code: "" },
      worker: { ...w, io: applyIO(w.io,Interrupt) } })
  }
  pure def acknowledge(a: Work,r: Request): Work = match r.op {
    | Start => { ...a, startedAck: true }
    | Publish => if (r.data.commitId == 0) { ...a, stage: "upload" }
                 else { ...a, stage: "push", ackCommit: r.data.commitId }
    | Upload => { ...a, io: applyIO(a.io,Ack) }
    | Finish => { ...a, stage: "done" }
    | _ => a
  }
  action deliver = {
    val stale = conn.code == "stale_lease"
    val expired = conn.code == "lease_expired"
    val offline = conn.code == "not_connected"
    val ok = conn.code == "ok" or conn.code == "cancelling"
    all {
      conn.wire == "response", conn.daemon, conn.responsive,
      change("deliver",{ ...sys, worker: if (ok) acknowledge(w,conn.msg) else w,
        net: { ...conn, pending: expired or offline, wire: "idle",
          confirmed: not(expired or offline), socket: conn.socket and not(offline),
          lost: conn.lost or stale, cancel: conn.cancel or conn.code == "cancelling" } })
    }
  }
  // Crash, open-but-unresponsive, closed socket. A child can continue
  // independently of the daemon. Only the volatile wire state is discarded.
  action disconnect(crash: bool,openSocket: bool): bool = all {
    conn.daemon,
    change("disconnect",{ ...sys, net: { ...conn, daemon: not(crash), socket: openSocket,
      responsive: false, confirmed: false, wire: "idle", code: "" },
      worker: { ...w, io: applyIO(w.io,Interrupt) } })
  }
  action reopen = all {
    not(online), conn.wire == "idle",
    channel("open",{ ...conn, daemon: true, socket: true, responsive: true, confirmed: w.id == 0 or conn.lost or w.stage == "done" })
  }
  action renew = {
    val r = forWork(w,Renew)
    val a = respond(view(cp,r,n),r,n)
    all {
      w.id > 0, conn.daemon, conn.socket, conn.responsive, conn.wire == "idle",
      not(conn.lost), w.stage != "done",
      change("renew",{ ...sys, cp: transact(cp,r,n,cp.latest.token+2,n+lifetime),
        net: { ...conn, confirmed: true, lost: a.code == "stale_lease",
          cancel: conn.cancel or a.code == "cancelling" } })
    }
  }
  action requestCancel = all {
    not(terminal(cp.phase)), change("cancel",{ ...sys,
      cp: transact(cp,request(Cancel,0,0),n,cp.latest.token+2,n+lifetime) })
  }
  action honourStop = all {
    conn.daemon, w.id != 0, w.stage != "done", w.stage != "discard",
    conn.lost or (conn.cancel and not(w.agentEnded) and g.stop != "cancel"),
    save("halt",{ ...w, stage: if (conn.lost) "discard" else if (g.leader) "work" else "stopping",
      outcome: if (conn.lost) w.outcome else Cancelled, group: { ...g, stop: if (conn.lost) "stale" else "cancel" } })
  }
  action cancelledRun = all {
    conn.daemon, g.stop == "cancel", idle(g), w.stage == "work",
    save("cancelled",{ ...w, stage: "stopping" })
  }
  // May be used to exercise stale handling while the original process
  // still runs. The other worker does no forge work in this projection.
  action supersede(other: int): bool = {
    val j = transact(cp,request(Claim,other,0),n,cp.latest.token+2,n+lifetime)
    all {
      workerIds.contains(other), other != w.worker, w.id != 0,
      cp.latest.token == w.lease, j.latest.token != cp.latest.token,
      change("supersede",{ ...sys, cp: j })
    }
  }
  action uploaded = all {
    conn.daemon, not(conn.lost), not(conn.pending), not(needsStart),
    w.stage == "upload", ready(w.io),
    save("uploaded",{ ...w, stage: if (w.outcome == Failed or w.outcome == Cancelled) "cleanup" else "write" })
  }
  // The publishing agent may write or merge locally, but cannot push.
  action publisher = all {
    publishable, idle(g), w.ws, w.stage == "write" or w.stage == "merge",
    save("publisher",{ ...w, stage: "publisher", group: spawn(n) })
  }
  action built(k: int): bool = all {
    publishable, w.stage == "publisher", g.leader, g.stop == "", k > 0,
    not(w.changed) or (k != w.data.commitId and not(f.ancestors.contains(k))),
    save("built",{ ...w, stage: "built", checkpoint: false, group: { ...g, stop: "result" },
      data: { branch: if (not(w.changed or f.pr)) 0 else 1, body: k, reason: w.outcome,
              commitId: if (w.changed) k else w.workspaceBase,
              origin: w.id, harness: 1, session: 99 } })
  }
  action checkpoint = all {
    conn.daemon, idle(g), w.ws, Set("built","cleanup","discard").contains(w.stage),
    not(w.checkpoint),
    save("checkpoint",{ ...w, checkpoint: true, stage: if (w.stage != "built") w.stage
        else if (w.changed) "record" else if (f.pr) "pr" else "cleanup" })
  }
  action push = all {
    publishable, w.stage == "push", not(f.flight), idle(g), w.checkpoint,
    change("push",{ ...sys, forge: { ...f, flight: true, writer: w.worker, sender: w.id, pendingCommit: w.data.commitId } })
  }
  // Completion of a previously started effect is external to the worker.
  action pushed = all {
    f.flight, change("pushed",{ ...sys,
      forge: { ...f, head: f.pendingCommit, ancestors: f.ancestors.union(Set(f.pendingCommit)),
               pushed: f.pendingCommit, flight: false },
      worker: if (conn.daemon and f.sender == w.id and w.stage == "push") { ...w, stage: "pr", attempts: 0 } else w })
  }
  action conflict(otherHead: int): bool = all {
    f.flight, otherHead > 0, otherHead != f.pendingCommit,
    change("conflict",{ ...sys, forge: { ...f, flight: false, head: otherHead,
      ancestors: f.ancestors.union(Set(otherHead)) }, worker: if (conn.daemon and f.sender == w.id and w.stage == "push") { ...w, stage: "merge" } else w })
  }
  action remoteAdvance(k: int): bool = all {
    k > 0, not(f.flight), k != f.head, k != w.data.commitId, k != w.saved.commitId,
    change("remote",{ ...sys, forge: { ...f, head: k, ancestors: f.ancestors.union(Set(k)) } })
  }
  action forgeError = all {
    publishable, (f.flight and f.sender == w.id) or Set("pr","verify").contains(w.stage),
    change("retry",{ ...sys, forge: { ...f, flight: false },
      worker: if (w.attempts < 3) { ...w, attempts: w.attempts+1 }
        else { ...w, stage: "cleanup", outcome: Failed, data: { ...w.data, reason: Failed } } })
  }
  // This also models rechecking the remote after the daemon missed a push response.
  action findPush = all {
    publishable, w.stage == "push", not(f.flight), f.ancestors.contains(w.data.commitId),
    save("found",{ ...w, stage: "pr", attempts: 0 })
  }
  action ensurePR = {
    val draft = if (target.existing and not(target.questionDraft)) f.draft
                else w.outcome == InputRequired
    all {
      publishable, w.stage == "pr", idle(g), f.pr or w.changed,
      change("pr",{ ...sys, forge: { ...f, pr: true, draft: draft, base: destination(target), body: w.data.body,
         opened: if (f.pr) f.opened else f.opened+1 } })
    }
  }
  action prAnswered = all {
    publishable, w.stage == "pr", f.pr, f.body == w.data.body, f.base == destination(target),
    (if (target.existing and not(target.questionDraft)) f.draft == target.originalDraft
     else f.draft == (w.outcome == InputRequired)),
    save("prAck",{ ...w, stage: "verify", attempts: 0 })
  }
  action verifyPR = all {
    publishable, w.stage == "verify", f.pr, f.ancestors.contains(w.data.commitId),
    save("verify",{ ...w, stage: "cleanup", verified: w.data.commitId })
  }
  action destroy = all {
    conn.daemon, idle(g), w.ws, w.checkpoint, w.stage == "cleanup" or w.stage == "discard",
    w.stage == "discard" or w.outcome == Failed or w.outcome == Cancelled or
      not(w.changed) or f.ancestors.contains(w.data.commitId),
    save("destroy",{ ...w, ws: false })
  }
  action storeResult = all {
    conn.daemon, not(conn.lost), idle(g), not(w.ws), w.stage == "cleanup",
    save("stored",{ ...w, storedResult: true, stage: "finish", group: quiet })
  }
  val workEnded = terminal(cp.phase) and cp.latest.result
  val pushedByWorker = verb == "push" implies and {
    f.writer == w.worker, connected(prev.net), active(prev.cp.latest,prev.now),
    prev.cp.latest.token == w.lease, w.ackCommit == w.data.commitId,
    cp.recorded == w.data, w.io.ack, w.checkpoint, idle(g)
  }
  val publishResult = (workEnded and cp.latest.eid == w.id and
    (cp.phase == Ended(Completed) or cp.phase == Ended(InputRequired))) implies and {
      not(w.changed) or (f.pr and f.ancestors.contains(cp.finalData.commitId) and
        w.verified == cp.finalData.commitId and w.verified != 0),
      (f.pr implies f.base == destination(target)),
      (not(w.changed or target.existing) implies not(f.pr)),
      (f.pr and target.existing and not(target.questionDraft) implies f.draft == target.originalDraft),
      (f.pr and (not(target.existing) or target.questionDraft) implies
        (f.draft iff cp.phase == Ended(InputRequired)))
    }
  val takeoverData = (verb == "obtain" implies w.saved == prev.cp.recorded) and
    (verb == "recover" implies (w.data == prev.cp.recorded and not(w.io.ran or w.ws))) and
    (verb == "prepare" implies not(w.fetched.contains(w.saved.commitId)))
  val lifetimeSafe = and {
    (Set("checkpoint","destroy","publisher").contains(verb) implies idle(prev.worker.group)),
    (verb == "destroy" implies prev.worker.checkpoint),
    ((g.leader or g.tools) implies w.ws),
    (w.storedResult implies (not(w.ws) and idle(g))),
    (verb == "resume" implies ((not(prev.worker.agentEnded) or w.stage == "publisher") and
      (prev.worker.group.stop != "crash" or connected(prev.net)))),
    (g.steered and verb == "resume" implies prev.worker.group.stop == "tool")
  }
  val uploadConsistent = (w.io.object iff sys.r2.keys().contains(w.id)) and
    (w.io.ack implies w.io.object) and
    (prev.r2.keys().forall(i => sys.r2.keys().contains(i)))
  val noDuplicate = f.opened <= 1 and cp.settlements <= 1
  val quietWorkspace = (verb == "resume" or verb == "launch") implies idle(prev.worker.group)
  val safeSignals = g.groupSignal implies g.sameIdentity
  val attemptLimit = g.resumes <= 5
  val sameFetch = w.ws implies (w.workspaceBase == w.tip and w.fetched.contains(w.tip))
  val recovered = verb == "recover"
  val ran = w.io.ran
  val reportOrder = verb == "send" implies and {
    connected(prev.net), conn.pending,
    (conn.msg.op == Finish implies (w.storedResult and (not(w.io.file) or w.io.ack))),
    (conn.msg.op == Publish implies (w.agentEnded and w.startedAck))
  }
  val durable = prev.net.pending and verb != "deliver" and verb != "obtain" implies
    (conn.pending and conn.msg == prev.net.msg)
  val objectStored = (w.io.accepted and w.io.file) implies
    (sys.r2.keys().contains(w.id) and w.io.object)
  val ranNoFile = w.io.accepted and w.io.ran and not(w.io.file)
  val persisted = sys.r2.keys().contains(w.id)
  val baseSafety = and { quietWorkspace, safeSignals, attemptLimit, sameFetch, reportOrder, durable, objectStored }
  val replayEffect = (verb == "duplicate" and prev.net.code == "ok") implies
    (cp.settlements == prev.cp.settlements and cp.recorded == prev.cp.recorded and
     cp.latest.started == prev.cp.latest.started)
  val storageProjection = and {
    (verb == "session" implies enabledIO(prev.worker.io,Session)),
    (verb == "write" implies enabledIO(prev.worker.io,Write)),
    (verb == "deliver" and prev.net.code == "ok" and prev.net.msg.op == Upload implies
      enabledIO(prev.worker.io,Ack)),
    (cp.settlements > prev.cp.settlements implies
      (w.io.accepted and enabledIO(prev.worker.io,Accept))),
    (verb == "tx" and conn.wire == "r2" implies enabledIO(prev.worker.io,Authorise))
  }
  val overlap = g.leader and sys.retired.keys().exists(i => sys.retired.get(i).group.leader)
  val effectOfCancel = cp.phase == Ended(Cancelled) and w.agentEnded and w.outcome == Completed
  temporal succeeds = eventually(cp.phase == Ended(Completed))
  temporal noStall = always((g.leader and n-g.lastOutput >= idleLimit) implies
    eventually(not(g.leader) or n-g.lastOutput < idleLimit))
  val completionBound = (verb == "pushed" implies
    (f.head == prev.forge.pendingCommit and (prev.forge.sender != w.id implies w == prev.worker))) and
    (verb == "launch" implies not(prev.forge.flight))
  val staleBase = verb == "launch" and w.saved.commitId != 0 and
    f.ancestors.contains(w.saved.commitId) and not(w.fetched.contains(w.saved.commitId))
  val pipelineSafe = and { completionBound, baseSafety, pushedByWorker, publishResult, lifetimeSafe,
                           uploadConsistent, noDuplicate, takeoverData, replayEffect, storageProjection }
  val finished = w.stage == "done"
  val pushedOnce = f.pushed != 0
  val timedOut = verb == "abort"
  val retried = verb == "resume"
  action pick = { nondet who = workerIds.oneOf() obtain(who) }
  action replace = { nondet who = workerIds.oneOf() supersede(who) }
  action agentEnd = {
    nondet reason = Set(Completed,Failed,InputRequired).oneOf()
    nondet changes = Bool.oneOf()
    ended(reason,changes)
  }
  action performWork = any { fetch, prepare, recoverPush, launch, session, stopped,
    uploaded, publisher, built(f.head+w.data.commitId+1), checkpoint, push, pushed,
    findPush, ensurePR, prAnswered, verifyPR, destroy, storeResult }
  action reports = any { enqueue, send, transaction, writeR2, deliver }
  action faults = any { duplicate, undoCreate, childCrash(true), failedSetup, retryableFailure, disconnect(true,false),
    disconnect(false,true), requestCancel, conflict(f.head+1), forgeError, replace }
  action supervise = any { detect, kill, sweep, restartRun, exhausted, honourStop, cancelledRun, renew, reopen }
  // Bias a separate sampler towards successful paths without changing
  // the transitions available to directed replay.
  action normal = any { pick, performWork, reports, agentEnd, kill, sweep, elapse(1), renew }
  action step = any { pick, performWork, reports, supervise, faults, agentEnd,
    output(true), output(false), otherOutput, status, elapse(1), remoteAdvance(f.head+1) }
}
