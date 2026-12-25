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
  type Target = { source: int, explicit: int, baseBranch: int, defaultBranch: int,
                  existing: bool, originalDraft: bool }
  const target: Target
  type Forge = { trailer: int, pendingOrigin: int, head: int, ancestors: Set[int], pr: bool, draft: bool,
                 base: int, body: int, opened: int, flight: bool, pendingCommit: int, sender: int, pushed: int, writer: int }
  type Work = {
    omitDiff: bool, diff: int, base: int, pushAck: bool,
    id: int, lease: int, worker: int, stage: str, ws: bool, checkpoint: bool,
    fetched: Set[int], tip: int, workspaceBase: int, remote: int, origin: int,
    agentEnded: bool, startedAck: bool, outcome: Reason, changed: bool,
    data: Publication, announced: bool, verified: int, attempts: int, storedResult: bool,
    group: Group, io: Receipt, retryHang: bool, hasSession: bool
  }
  type Transcript = { outcome: Reason, agent: int, session: int, lastMessage: int, base: int, diff: int, branch: int }
  pure val noFile = { outcome: Failed, agent: 0, session: 0, lastMessage: 0, base: 0, diff: -1, branch: 0 }
  // The grant is an API projection, not an execution row.
  type Award = { pushed: Confirmation, verified: Confirmation, worker: int, token: int, eid: int, recovery: Recovery }
  pure val noAward = { pushed: unpublished, verified: unpublished, worker: 0, token: 0, eid: 0, recovery: emptyAttempt.recovery }
  type Link = { daemon: bool, socket: bool, responsive: bool, confirmed: bool, lost: bool,
                cancel: bool, pending: bool, msg: Request, wire: str, code: str,
                file: Transcript, award: Award, requesting: int, retries: int }
  type World = { cp: Job, worker: Work, net: Link, forge: Forge, now: int,
                 r2: int -> Transcript, retired: int -> Work }
  var sys: World
  var prev: World
  var verb: str
  pure val unassigned: Work = {
    omitDiff: false, diff: 0, base: 0, pushAck: false,
    id: 0, lease: 0, worker: 0, stage: "new", ws: false, checkpoint: false,
    fetched: Set(), tip: 0, workspaceBase: 0, remote: 0, origin: 0,
    agentEnded: false, startedAck: false, outcome: Failed, changed: false, data: blank,
    announced: false, verified: 0, attempts: 0, storedResult: false,
    group: quiet, io: initialIO, retryHang: false, hasSession: false
  }
  pure val link: Link = { daemon: true, socket: true, responsive: true, confirmed: true, lost: false,
    cancel: false, pending: false, msg: request(Inspect,0,0), wire: "idle", code: "",
    file: noFile, award: noAward, requesting: 0, retries: 0 }
  pure def destination(t: Target): int =
    if (t.explicit != 0) t.explicit else if (t.baseBranch != 0) t.baseBranch else t.defaultBranch
  pure def initial(t: Target): World = {
    cp: { ...fresh, source: t.source, targetPr: if (t.existing) 1 else 0 }, worker: unassigned, net: link, now: 0, r2: Map(), retired: Map(),
    forge: { trailer: 0, pendingOrigin: 0, head: 1, ancestors: Set(1), pr: t.existing, draft: t.originalDraft,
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
  pure def refOf(a: Work): Confirmation = { branch: a.data.branch, commitId: a.data.commitId, pr: a.data.pr }
  pure def forWork(a: Work,o: Op): Request = {
    val r = request(o,a.worker,a.lease)
    { ...r, workspaceBase: a.workspaceBase, eid: if (o == Read) a.origin else r.eid,
      agent: if (a.data.harness != 0) a.data.harness else r.agent,
      sid: if (a.data.session != 0) a.data.session else r.sid,
      confirmation: if (o == Pushed) { ...refOf(a), pr: 0 } else if (o == Published) refOf(a) else unpublished,
      outcome: if (o == Finish) a.outcome else r.outcome,
      data: if (o != Finish or not(success(a.outcome))) blank
        else if (not(a.changed) and a.outcome == Completed) { ...a.data, commitId: 0 } else a.data }
  }
  action init = all {
    lifetime > 0, idleLimit > 0, sys' = initial(target), prev' = initial(target), verb' = "init"
  }
  action change(label: str,x: World): bool = all { sys' = x, prev' = sys, verb' = label }
  action save(label: str,x: Work): bool = change(label,{ ...sys, worker: x })
  action channel(label: str,c: Link): bool = change(label,{ ...sys, net: c })
  action elapse(dt: int): bool = all { dt > 0, change("time",{ ...sys, now: n+dt }) }
  // On replacement the lost machine's journal is retained as an inert
  // snapshot. A live former holder's stale handling can be run separately.
  action issueClaim(who: int): bool = all {
    workerIds.contains(who), conn.wire == "idle",
    (w.id == 0 and online) or (w.id != 0 and w.worker != who and not(online)) or
      (conn.lost and idle(g) and not(w.ws) and not(conn.pending)),
    channel("acquire",{ ...conn, requesting: who, wire: "claim", retries: 0 })
  }
  action decideClaim(openSocket: bool): bool = {
    val r = { ...request(Claim,conn.requesting,0), socket: openSocket }
    val j = transact(cp,r,n,cp.latest.token+2,n+lifetime)
    val award = if (j.latest.token == cp.latest.token) noAward else
      { token: j.latest.token, eid: j.latest.eid, worker: j.latest.owner, recovery: j.latest.recovery,
        pushed: j.latest.pushed, verified: j.latest.published }
    all {
      conn.wire == "claim",
      change("grant",{ ...sys, cp: j, net: { ...conn, wire: "grant", award: award,
        code: respond(view(cp,r,n),r,n).code } })
    }
  }
  action receiveClaim = {
    val a = conn.award
    all {
      conn.wire == "grant",
      if (conn.code != "granted") channel("empty",{ ...conn, wire: "idle", requesting: 0 })
      else change("obtain",{ ...sys, net: link,
        retired: if (w.id == 0) sys.retired else sys.retired.put(w.id,w),
        worker: { ...unassigned, stage: "fetch", origin: a.recovery.origin,
          remote: a.pushed.commitId, changed: a.pushed.commitId != 0, pushAck: a.pushed.commitId != 0,
          data: { ...blank, branch: a.pushed.branch, pr: a.verified.pr },
          worker: a.worker, lease: a.token, id: a.eid } })
    }
  }
  // A lost grant remains leased. Its replacement request selects independently.
  action retryClaim = all {
    conn.wire == "claim" or conn.wire == "grant", conn.retries < 2,
    channel("retryClaim",{ ...conn, wire: "claim", award: noAward, code: "", retries: conn.retries+1 })
  }
  action abandonClaim = all {
    conn.retries == 2,
    conn.wire == "claim" or conn.wire == "grant",
    channel("abandon",{ ...conn, award: noAward, wire: "idle", requesting: 0, code: "" })
  }
  action claiming(who: int): bool = any { issueClaim(who), decideClaim(true), receiveClaim }
  action beginRecovery = all {
    publishable, w.stage == "check", w.origin != 0,
    save("read",{ ...w, stage: "read" })
  }
  val canFetch = publishable and w.stage == "fetch" and not(f.flight)
  action fetch = all {
    canFetch,
    save("fetch",{ ...w, fetched: f.ancestors, tip: f.head, remote: if (w.pushAck) w.remote else if (w.origin != 0 and f.trailer == w.origin) f.pushed else 0, stage: "check" })
  }
  action prepare = all {
    publishable, w.stage == "check", not(conn.cancel), w.origin == 0, not(w.pushAck),
    save("prepare",{ ...w, ws: true, workspaceBase: w.tip, stage: "ready" })
  }
  // -1 means the diff was omitted; zero is a complete empty diff. Positive
  // symbols identify the exact changes, not just whether the workspace was dirty.
  action rebuild = all {
    publishable, w.stage == "message", w.remote == 0, w.diff >= 0, w.fetched.contains(w.base),
    save("rebuild",{ ...w, stage: "write", ws: true, workspaceBase: w.base, tip: w.base })
  }
  action recoverMessage(message: int): bool = all {
    publishable, w.stage == "message", w.remote != 0, w.fetched.contains(w.remote), message > 0,
    save("message",{ ...w, stage: "pr", changed: true, data: { ...w.data, branch: if (w.data.branch == 0) 1 else w.data.branch, commitId: w.remote,
      body: if (f.pr and f.body != 0 and f.pushed == w.remote) f.body else message } })
  }
  action launch = all {
    publishable, not(f.flight), w.stage == "ready", not(conn.cancel), idle(g), w.ws,
    save("launch",{ ...w, stage: "work", group: spawn(n), io: applyIO(w.io,Launch) })
  }
  action session = all {
    w.stage == "work", g.leader, not(w.io.file),
    save("session",{ ...w, hasSession: true, io: applyIO(w.io,Session) })
  }
  action publisherSession = all {
    w.stage == "publisher", g.leader, g.stop == "", not(w.hasSession),
    save("publisherSession",{ ...w, hasSession: true })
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
    (w.retryHang or (online and mine)), g.resumes < 5, w.hasSession,
    (w.stage != "publisher" or publishable),
    save("resume",{ ...w, group: resume(g,n), retryHang: false })
  }
  action exhausted = all {
    continueWork, idle(g), recovering, w.stage == "work" or w.stage == "publisher", g.resumes == 5 or not(w.hasSession),
    w.retryHang or (online and mine),
    save("exhausted",{ ...w, agentEnded: true, outcome: Failed, stage: "stopping",
      group: { ...g, stop: "failed" } })
  }
  action endWith(why: Reason,changes: bool,oversized: bool): bool = all {
    w.stage == "work", g.leader, not(conn.lost), why != Cancelled,
    w.io.file or why == Failed,
    save("ended",{ ...w, agentEnded: true, outcome: why, changed: changes, omitDiff: oversized and changes, diff: if (changes) w.id else 0,
      stage: "stopping", group: { ...g, stop: "result" } })
  }
  action ended(why: Reason,changes: bool): bool = endWith(why,changes,false)
  action failedSetup = all {
    continueWork, publishable, w.stage == "check", w.origin == 0,
    save("setupFailed",{ ...w, agentEnded: true, outcome: Failed, stage: "stopping" })
  }
  action stopped = all {
    conn.daemon, w.stage == "stopping", idle(g), not(conn.lost),
    save("stopped",{ ...w, io: applyIO(w.io,Seal), stage: if (success(w.outcome)) "record" else "upload" })
  }

  // The durable queue head is set before sending. It survives all losses.
  val needsStart = w.io.file and not(w.startedAck)
  val nextReport = if (needsStart) Start
    else if (w.stage == "read") Read
    else if (w.stage == "record") Publish
    else if (w.stage == "pr" and w.changed and not(w.pushAck)) Pushed
    else if (w.stage == "confirm") Published
    else if (w.stage == "upload" and w.io.file and not(w.io.ack)) Upload
    else if (w.stage == "finish" and ready(w.io)) Finish else Inspect
  action enqueue = all {
    conn.daemon, conn.wire == "idle", not(conn.pending), not(conn.lost), nextReport != Inspect,
    channel("enqueue",{ ...conn, msg: forWork(w,nextReport), pending: true })
  }
  // The response to an already processed duplicate can be lost before
  // the retained head gets its answer. Later reports cannot overtake it (§4).
  action duplicate = {
    val r = withStorageFor(cp,conn.msg,sys.r2.keys())
    all {
      conn.wire == "response", conn.pending, report(r.op), online,
      change("duplicate",{ ...sys, cp: transact(cp,r,n,cp.latest.token+2,n+lifetime),
        worker: { ...w, io: if (respond(view(cp,r,n),r,n).change == Settle) applyIO(w.io,Accept) else w.io } })
    }
  }
  action send = all {
    online, conn.wire == "idle", conn.pending,
    mine or conn.lost or conn.msg.op == Start or (conn.msg.op == Finish and w.io.accepted),
    channel("send",{ ...conn, wire: "request" })
  }
  action transaction = {
    val r = withStorageFor(cp,{ ...conn.msg, socket: conn.socket },sys.r2.keys())
    val a = respond(view(cp,r,n),r,n)
    val writing = conn.msg.op == Upload and a.code == "ok"
    val reading = conn.msg.op == Read and a.code == "ok"
    all {
      conn.wire == "request", conn.responsive,
      change("tx",{ ...sys, cp: transact(cp,r,n,cp.latest.token+2,n+lifetime),
        worker: { ...w, io: if (writing) applyIO(w.io,Authorise)
                else if (a.change == Settle) applyIO(w.io,Accept) else w.io },
        net: { ...conn, wire: if (writing) "r2" else if (reading) "download" else "response", code: a.code } })
    }
  }
  action readR2 = all {
    conn.wire == "download", conn.msg.op == Read, conn.code == "ok",
    if (sys.r2.keys().contains(conn.msg.eid))
      channel("download",{ ...conn, wire: "response", file: sys.r2.get(conn.msg.eid) })
    else channel("absent",{ ...conn, wire: "response", file: noFile, code: "missing" })
  }
  // This wire serializes renewals. A timed-out transfer can still fail
  // (retryableFailure); an earlier authorization cannot publish its bytes.
  action writeR2 = all {
    conn.wire == "r2", w.io.authorised, mine,
    change("write",{ ...sys, r2: sys.r2.put(w.id,{ outcome: w.outcome, agent: conn.msg.agent,
      session: conn.msg.sid, lastMessage: w.id, base: w.workspaceBase, branch: w.data.branch,
      diff: if (w.omitDiff) -1 else w.diff }),
      worker: { ...w, io: applyIO(w.io,Write) }, net: { ...conn, wire: "response" } })
  }
  action retryableFailure = all {
    Set("request","response","r2","download").contains(conn.wire),
    change("lost",{ ...sys, net: { ...conn, wire: "idle", code: "" },
      worker: { ...w, io: applyIO(w.io,Interrupt) } })
  }
  pure def acknowledge(a: Work,r: Request,file: Transcript): Work = match r.op {
    | Read => { ...a, base: file.base, diff: file.diff, data: { branch: if (a.pushAck) a.data.branch else file.branch, commitId: 0, origin: r.eid,
        harness: file.agent, session: file.session, body: file.lastMessage, reason: file.outcome,
        pr: a.data.pr, questionId: if (file.outcome == InputRequired) file.lastMessage else 0 },
        outcome: file.outcome, changed: file.diff > 0 or a.remote != 0, announced: true, stage: "message", agentEnded: true, io: applyIO(a.io,Seal) }
    | Start => { ...a, startedAck: true }
    | Publish => { ...a, stage: "upload", announced: true }
    | Pushed => { ...a, pushAck: true }
    | Published => { ...a, stage: "cleanup" }
    | Upload => { ...a, io: applyIO(a.io,Ack) }
    | Finish => { ...a, stage: "done" }
    | _ => a
  }
  val unavailable = conn.msg.op == Read and w.remote == 0 and
    (conn.code == "missing" or (conn.code == "ok" and conn.file.diff == -1))
  action deliver = {
    val stale = conn.code == "stale_lease"
    val expired = conn.code == "lease_expired"
    val offline = conn.code == "not_connected"
    val ok = conn.code == "ok" or conn.code == "cancelling"
    all {
      conn.wire == "response", conn.daemon, conn.responsive, conn.code != "missing", not(unavailable),
      change("deliver",{ ...sys, worker: if (ok) acknowledge(w,conn.msg,conn.file) else w,
        net: { ...conn, pending: expired or offline, wire: "idle", file: noFile,
          confirmed: not(expired or offline), socket: conn.socket and not(offline),
          lost: conn.lost or stale, cancel: conn.cancel or conn.code == "cancelling" } })
    }
  }
  action missing = all {
    publishable, conn.wire == "response", unavailable, conn.msg.op == Read,
    change("deliver",{ ...sys, worker: { ...w, stage: "check", origin: 0 },
      net: { ...conn, pending: false, wire: "idle" } })
  }
  // Crash, open-but-unresponsive, closed socket. A child can continue
  // independently of the daemon. Only the volatile wire state is discarded.
  action disconnect(crash: bool,openSocket: bool): bool = all {
    conn.daemon,
    change("disconnect",{ ...sys, net: { ...conn, daemon: not(crash), socket: openSocket,
      responsive: false, confirmed: false, wire: "idle", code: "", file: noFile, award: noAward, requesting: 0, retries: 0 },
      worker: { ...w, io: applyIO(w.io,Interrupt) } })
  }
  action reopen = all {
    not(online), conn.wire == "idle",
    channel("open",{ ...conn, daemon: true, socket: true, responsive: true, confirmed: w.id == 0 or conn.lost or w.stage == "done" })
  }
  action issueRenew = all {
    w.id > 0, conn.daemon, conn.socket, conn.responsive, conn.wire == "idle",
    not(conn.lost), w.stage != "done",
    channel("renewRequest",{ ...conn, wire: "renew" })
  }
  action decideRenew(openSocket: bool): bool = {
    val r = { ...forWork(w,Renew), socket: openSocket }
    all {
      conn.wire == "renew",
      change("renewTx",{ ...sys, cp: transact(cp,r,n,cp.latest.token+2,n+lifetime),
        net: { ...conn, wire: "renewReply", code: respond(view(cp,r,n),r,n).code } })
    }
  }
  action receiveRenew = all {
    conn.wire == "renewReply",
    channel("renew",{ ...conn, wire: "idle", confirmed: conn.code != "not_connected",
      socket: conn.code != "not_connected", lost: conn.code == "stale_lease",
      cancel: conn.cancel or conn.code == "cancelling" })
  }
  action renewing = any { issueRenew, decideRenew(true), receiveRenew }
  action requestCancel = all {
    not(terminal(cp.phase)), change("cancel",{ ...sys,
      cp: transact(cp,request(Cancel,0,0),n,cp.latest.token+2,n+lifetime) })
  }
  action honourStop = all {
    conn.daemon, w.id != 0, w.stage != "done", w.stage != "discard", not(w.storedResult) or conn.lost,
    conn.lost or (w.origin == 0 and conn.cancel and not(w.agentEnded) and g.stop != "cancel"),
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
    publishable, not(conn.pending), not(needsStart),
    w.stage == "upload", ready(w.io),
    save("uploaded",{ ...w, stage: if (w.outcome == Failed or w.outcome == Cancelled) "cleanup" else "write" })
  }
  // The publishing agent may write or merge locally, but cannot push.
  action publisher = all {
    publishable, idle(g), w.ws, w.stage == "write" or w.stage == "merge",
    save("publisher",{ ...w, stage: "publisher", hasSession: false, group: spawn(n) })
  }
  action built(k: int): bool = all {
    publishable, w.stage == "publisher", g.leader, g.stop == "", k > 0,
    not(w.changed) or (k != w.data.commitId and not(f.ancestors.contains(k))),
    save("built",{ ...w, stage: "built", attempts: 0, checkpoint: false, group: { ...g, stop: "result" },
      data: { branch: if (not(w.changed or f.pr)) 0 else if (w.data.branch != 0) w.data.branch else 1, body: k, reason: w.outcome,
              commitId: if (w.changed) k else w.workspaceBase,
              origin: if (w.origin == 0) w.id else w.origin, harness: if (w.data.harness == 0) 1 else w.data.harness,
              session: if (w.data.session == 0) 99 else w.data.session, pr: 0,
              questionId: if (w.outcome != InputRequired) 0 else if (w.origin == 0) w.id else w.data.questionId } })
  }
  action checkpoint = all {
    publishable or (conn.daemon and w.stage == "discard"), idle(g), w.ws, Set("built","cleanup","discard").contains(w.stage),
    not(w.checkpoint),
    save("checkpoint",{ ...w, checkpoint: true, stage: if (w.stage != "built") w.stage
        else if (w.changed) "push" else if (f.pr) "pr" else "cleanup" })
  }
  action push = all {
    publishable, w.stage == "push", not(f.flight), idle(g), w.checkpoint,
    change("push",{ ...sys, forge: { ...f, flight: true, pendingOrigin: w.data.origin, writer: w.worker, sender: w.id, pendingCommit: w.data.commitId } })
  }
  // Completion of a previously started effect is external to the worker.
  action pushed = all {
    f.flight, change("pushed",{ ...sys,
      forge: { ...f, head: f.pendingCommit, ancestors: f.ancestors.union(Set(f.pendingCommit)),
               pushed: f.pendingCommit, trailer: f.pendingOrigin, flight: false },
      worker: if (conn.daemon and f.sender == w.id and f.pendingCommit == w.data.commitId and w.stage == "push") { ...w, stage: "pr", attempts: 0 } else w })
  }
  action conflict(otherHead: int): bool = all {
    f.flight, otherHead > 0, otherHead != f.pendingCommit,
    change("conflict",{ ...sys, forge: { ...f, flight: false, head: otherHead,
      ancestors: f.ancestors.union(Set(otherHead)) }, worker: if (conn.daemon and f.sender == w.id and w.stage == "push") { ...w, stage: "merge" } else w })
  }
  action remoteAdvance(k: int): bool = all {
    k > 0, not(f.flight), k != f.head, k != w.data.commitId, not(f.ancestors.contains(k)),
    change("remote",{ ...sys, forge: { ...f, head: k, ancestors: f.ancestors.union(Set(k)) } })
  }
  action forgeError(retry: bool): bool = all {
    publishable, (f.flight and f.sender == w.id and w.stage == "push") or Set("pr","verify").contains(w.stage),
    retry == (w.attempts < 3),
    change("retry",{ ...sys, forge: { ...f, flight: false },
      worker: if (retry) { ...w, attempts: w.attempts+1 }
        else { ...w, stage: "cleanup", outcome: Failed, data: { ...w.data, reason: Failed } } })
  }
  // This also models rechecking the remote after the daemon missed a push response.
  action findPush = all {
    publishable, w.stage == "push", not(f.flight), f.pushed == w.data.commitId, f.ancestors.contains(w.data.commitId),
    save("found",{ ...w, stage: "pr", attempts: 0 })
  }
  action ensurePR = {
    val draft = w.outcome == InputRequired
    all {
      publishable, w.stage == "pr", idle(g), f.pr or w.changed, w.data.pr == 0,
      not(w.changed) or w.pushAck,
      change("pr",{ ...sys, forge: { ...f, pr: true, draft: draft, base: destination(target), body: w.data.body,
         opened: if (f.pr) f.opened else f.opened+1 } })
    }
  }
  action prAnswered = all {
    publishable, w.stage == "pr", f.pr, f.body == w.data.body, f.base == destination(target),
    f.draft == (w.outcome == InputRequired),
    not(w.changed) or w.pushAck,
    save("prAck",{ ...w, stage: "verify", attempts: 0 })
  }
  action verifyPR = all {
    publishable, w.stage == "verify", f.pr, f.ancestors.contains(w.data.commitId),
    // A replacement verifies an inherited PR without editing it, then reports that verification under its own lease.
    save("verify",{ ...w, attempts: 0, stage: if (w.changed) "confirm" else "cleanup", verified: w.data.commitId,
      data: { ...w.data, branch: if (w.data.branch == 0) 1 else w.data.branch, pr: 1 } })
  }
  action destroy = all {
    publishable or (conn.daemon and w.stage == "discard"), idle(g), w.ws, w.checkpoint, w.stage == "cleanup" or w.stage == "discard",
    w.stage == "discard" or w.outcome == Failed or w.outcome == Cancelled or
      not(w.changed) or f.ancestors.contains(w.data.commitId),
    save("destroy",{ ...w, ws: false })
  }
  action storeResult = all {
    publishable, idle(g), not(conn.pending), not(w.ws), w.stage == "cleanup",
    save("stored",{ ...w, storedResult: true, stage: "finish", group: quiet })
  }
  val workEnded = terminal(cp.phase) and cp.latest.result
  invariant pushedByWorker = verb == "push" implies and {
    f.writer == w.worker, connected(prev.net), active(prev.cp.latest,prev.now),
    prev.cp.latest.token == w.lease, w.announced,
    w.io.ack or (w.origin != 0 and not(w.io.ran)), w.checkpoint, idle(g)
  }
  invariant verifiedEnvelope = (conn.pending and conn.msg.op == Finish and
    (conn.msg.outcome == Completed or conn.msg.outcome == InputRequired)) implies and {
    (w.changed implies (f.pr and f.ancestors.contains(conn.msg.data.commitId) and
      w.verified == conn.msg.data.commitId and w.verified != 0)),
    (f.pr implies f.base == destination(target))
  }
  invariant acknowledged = (cp.latest.token == w.lease and cp.latest.release == Live and w.changed and
    conn.pending and conn.msg.op == Finish and success(conn.msg.outcome)) implies cp.latest.published.commitId == w.verified
  invariant storedPublication = (cp.phase == Ended(Completed) or cp.phase == Ended(InputRequired)) implies and {
    (w.changed implies (f.pr and f.ancestors.contains(cp.finalData.commitId) and
      w.verified == cp.finalData.commitId and w.verified != 0 and cp.latest.published.commitId == w.verified)),
    (f.pr implies f.base == destination(target)),
    (f.pr implies (f.draft iff cp.phase == Ended(InputRequired)))
  }
  invariant branchReached = (w.stage == "pr" and w.changed) implies f.ancestors.contains(w.data.commitId)
  invariant boundPublication = (w.stage == "pr" and w.changed and cp.latest.token == w.lease and
    cp.latest.release == Live) implies (cp.phase == Publishing and w.announced)
  val pushedOnce = f.pushed != 0
  invariant opensForChanges = (not(prev.forge.pr) and f.pr) implies
    (verb == "pr" and prev.worker.changed and prev.forge.ancestors.contains(prev.worker.data.commitId))
  invariant publishResult = (workEnded and cp.latest.eid == w.id and
    (cp.phase == Ended(Completed) or cp.phase == Ended(InputRequired))) implies and {
      not(w.changed) or (f.pr and f.ancestors.contains(cp.finalData.commitId) and
        w.verified == cp.finalData.commitId and w.verified != 0 and cp.latest.published.commitId == w.verified),
      (f.pr implies f.base == destination(target)),
      (not(pushedOnce or target.existing) implies not(f.pr)),
      (f.pr implies (f.draft iff cp.phase == Ended(InputRequired)))
    }
  val recovered = verb == "deliver" and prev.net.msg.op == Read and prev.net.code == "ok" and w.origin != 0
  invariant takeoverData = (verb == "obtain" implies w.origin == prev.net.award.recovery.origin) and
    (recovered implies (not(w.io.ran or w.ws) and prev.net.msg.eid == w.origin and w.data.origin == w.origin and
      prev.net.file.outcome == w.outcome and prev.net.file.session == w.data.session)) and
    (verb == "prepare" implies w.origin == 0) and
    (verb == "fetch" implies not(prev.forge.flight))
  invariant rerunOnlyIfUnavailable = and {
    (w.origin != 0 implies not(w.io.ran)),
    ((prev.worker.origin != 0 and w.origin == 0 and verb != "obtain") implies
      (verb == "deliver" and prev.net.msg.op == Read and prev.worker.remote == 0 and
       ((prev.net.code == "missing" and not(prev.r2.keys().contains(prev.worker.origin))) or
        (prev.net.code == "ok" and prev.net.file.diff == -1))))
  }
  invariant publicationFence = (verb == "publisher" or verb == "stored" or verb == "pr" or
    verb == "verify" or verb == "rebuild" or verb == "message" or verb == "uploaded" or
    verb == "built" or verb == "push" or verb == "prAck" or verb == "found" or
    ((verb == "checkpoint" or verb == "destroy") and prev.worker.stage != "discard")) implies
    (connected(prev.net) and active(prev.cp.latest,prev.now) and prev.cp.latest.token == prev.worker.lease)
  invariant lateCancel = ((verb == "cancel" and prev.worker.agentEnded) implies
    (w == prev.worker and (prev.cp.phase == Publishing implies cp == prev.cp))) and
    ((verb == "halt" and prev.worker.agentEnded) implies prev.net.lost)
  invariant lifetimeSafe = and {
    (Set("checkpoint","destroy","publisher").contains(verb) implies idle(prev.worker.group)),
    (verb == "destroy" implies prev.worker.checkpoint),
    ((g.leader or g.tools) implies w.ws),
    (w.storedResult implies (not(w.ws) and idle(g))),
    (verb == "resume" implies ((not(prev.worker.agentEnded) or w.stage == "publisher") and
      (prev.worker.group.stop != "crash" or connected(prev.net)))),
    (g.steered and verb == "resume" implies prev.worker.group.stop == "tool")
  }
  // Backwards induction from any successful write: every preceding state
  // on the same transfer was live, including admission before renewal.
  invariant uploadInterval = and {
    ((verb == "tx" and conn.wire == "r2") implies
      (active(prev.cp.latest,prev.now) and prev.cp.latest.token == prev.net.msg.token)),
    ((prev.net.wire == "r2" and conn.wire == "r2" and mine) implies
      (active(prev.cp.latest,prev.now) and prev.cp.latest.token == prev.worker.lease))
  }
  invariant checkpointFence = (sys.r2 != prev.r2 or verb == "write") implies
    (active(prev.cp.latest,prev.now) and prev.cp.latest.token == prev.worker.lease)
  invariant uploadConsistent = (w.io.object iff sys.r2.keys().contains(w.id)) and
    (w.io.ack implies w.io.object) and
    (prev.r2.keys().forall(i => sys.r2.keys().contains(i)))
  invariant noDuplicate = f.opened <= 1 and cp.settlements <= 1
  invariant quietWorkspace = (verb == "resume" or verb == "launch") implies idle(prev.worker.group)
  invariant safeSignals = g.groupSignal implies g.sameIdentity
  invariant attemptLimit = g.resumes <= 5 and w.attempts <= 3
  invariant sameFetch = w.ws implies (w.workspaceBase == w.tip and w.fetched.contains(w.tip))
  val ran = w.io.ran
  invariant reportOrder = verb == "send" implies and {
    connected(prev.net), conn.pending,
    (conn.msg.op == Finish implies (w.storedResult and (not(w.io.file) or w.io.ack))),
    (conn.msg.op == Publish implies (w.agentEnded and w.startedAck and not(w.io.ack) and conn.msg.confirmation == unpublished)),
    (conn.msg.op == Pushed implies (w.agentEnded and not(w.pushAck) and
      w.data.commitId == conn.msg.confirmation.commitId and conn.msg.confirmation.pr == 0)),
    (conn.msg.op == Published implies (w.pushAck and w.verified == conn.msg.confirmation.commitId and f.pr)),
    (conn.msg.op != Finish implies conn.msg.data == blank)
  }
  invariant durable = prev.net.pending and verb != "deliver" and verb != "obtain" implies
    (conn.pending and conn.msg == prev.net.msg)
  invariant objectStored = (w.io.accepted and w.io.file) implies
    (sys.r2.keys().contains(w.id) and w.io.object)
  val ranNoFile = w.io.accepted and w.io.ran and not(w.io.file)
  val persisted = sys.r2.keys().contains(w.id)
  val baseSafety = and { quietWorkspace, safeSignals, attemptLimit, sameFetch, reportOrder, durable, objectStored }
  invariant replayEffect = (verb == "duplicate" and prev.net.code == "ok") implies
    (cp.settlements == prev.cp.settlements and cp.latest.publishing == prev.cp.latest.publishing and
     cp.latest.pushed == prev.cp.latest.pushed and cp.latest.published == prev.cp.latest.published and
     cp.latest.started == prev.cp.latest.started)
  invariant storageProjection = and {
    (verb == "session" implies enabledIO(prev.worker.io,Session)),
    (verb == "write" implies enabledIO(prev.worker.io,Write)),
    (verb == "deliver" and prev.net.code == "ok" and prev.net.msg.op == Upload implies
      enabledIO(prev.worker.io,Ack)),
    (cp.settlements > prev.cp.settlements implies
      (w.io.accepted and enabledIO(prev.worker.io,Accept))),
    (verb == "tx" and conn.wire == "r2" implies enabledIO(prev.worker.io,Authorise))
  }
  val overlap = g.leader and sys.retired.keys().exists(i => sys.retired.get(i).group.leader)
  temporal succeeds = eventually(cp.phase == Ended(Completed))
  val releasedGroup = verb == "kill" or verb == "crash" or verb == "obtain"
  val stopRequested = verb == "abort" or verb == "ended" or verb == "built" or verb == "halt"
  val progressEvent = verb == "output" or verb == "otherOutput"
  invariant recoveryEffects = and {
    (releasedGroup implies not(g.leader)), (stopRequested implies g.stop != ""),
    (progressEvent implies n-g.lastOutput < idleLimit)
  }
  // Restart the daemon after outages, or process the outstanding external stop.
  // No agent output or hang-detection event is assumed for a supervised run.
  temporal fairControl = always((g.leader and g.stop == "" and not(continueWork)) implies
    eventually(releasedGroup or stopRequested or always(continueWork)))
  temporal fairReaping = always((g.leader and g.stop != "") implies eventually(releasedGroup))
  temporal noStall = (detect.weakFair(Set(sys)) and fairControl and fairReaping) implies
    always((g.leader and n-g.lastOutput >= idleLimit) implies
      eventually(not(g.leader) or n-g.lastOutput < idleLimit))
  // §5.9: no progress, result, external stop, or replacement during supervision.
  // A missing session is itself a reason to fail instead of resuming.
  val watching = g.leader and g.stop == "" and (w.stage == "work" or w.stage == "publisher")
  val silent = continueWork and (w.stage != "publisher" or publishable) and
    not(Set("output","otherOutput","crash","ended","built","halt","obtain","launch","publisher","stored","deliver").contains(verb))
  val failedRecovery = w.agentEnded and w.outcome == Failed and w.stage == "stopping" and g.stop == "failed"
  action clockPulse = elapse(1)
  temporal sixFailures = (clockPulse.weakFair(Set(sys)) and detect.weakFair(Set(sys)) and
    kill.weakFair(Set(sys)) and sweep.weakFair(Set(sys)) and restartRun.weakFair(Set(sys)) and
    exhausted.weakFair(Set(sys))) implies
    always((watching and always(silent)) implies eventually(failedRecovery))
  invariant completionBound = (verb == "pushed" implies
    (f.head == prev.forge.pendingCommit and (prev.forge.sender != w.id implies w == prev.worker))) and
    (verb == "launch" implies not(prev.forge.flight))
  val rerunning = verb == "deliver" and prev.worker.origin != 0 and w.origin == 0
  invariant confirmedOnForge = cp.latest.published != unpublished implies and {
    f.pr, f.ancestors.contains(cp.latest.published.commitId),
    cp.latest.published.branch != 0, cp.latest.published.pr == 1
  }
  invariant noChangePR = (workEnded and success(cp.latest.reason) and not(w.changed or target.existing)) implies not(f.pr)
  val pipelineSafe = and { noChangePR, opensForChanges, completionBound, baseSafety, pushedByWorker, publishResult, lifetimeSafe,
                           publicationFence, lateCancel, rerunOnlyIfUnavailable, boundPublication, branchReached, confirmedOnForge, uploadConsistent, checkpointFence, uploadInterval, noDuplicate, takeoverData, replayEffect, storageProjection }
  val finished = w.stage == "done"
  val timedOut = verb == "abort"
  val retried = verb == "resume"
  action pick = { nondet who = workerIds.oneOf() claiming(who) }
  action replace = { nondet who = workerIds.oneOf() supersede(who) }
  action agentEnd = {
    nondet reason = Set(Completed,Failed,InputRequired).oneOf()
    nondet changes = Bool.oneOf()
    nondet oversized = Bool.oneOf()
    endWith(reason,changes,oversized)
  }
  action performWork = any { fetch, prepare, beginRecovery, rebuild, recoverMessage(w.data.body+1), launch, session, stopped,
    uploaded, publisher, built(f.head+w.data.commitId+1), checkpoint, push, pushed,
    findPush, ensurePR, prAnswered, verifyPR, destroy, storeResult }
  action reports = any { enqueue, send, transaction, writeR2, readR2, deliver, missing }
  action faults = any { retryClaim, abandonClaim, decideClaim(false), decideRenew(false), duplicate, undoCreate, childCrash(true), failedSetup, retryableFailure, disconnect(true,false),
    disconnect(false,true), requestCancel, conflict(f.head+1), forgeError(true), forgeError(false), replace }
  action supervise = any { detect, kill, sweep, restartRun, exhausted, honourStop, cancelledRun, renewing, reopen }
  // Bias a separate sampler towards successful paths without changing
  // the transitions available to directed replay.
  action normal = any { pick, performWork, reports, agentEnd, kill, sweep, elapse(1), renewing }
  action step = any { pick, performWork, reports, supervise, faults, agentEnd,
    output(true), output(false), otherOutput, status, clockPulse, remoteAdvance(f.head+1), publisherSession }
}
