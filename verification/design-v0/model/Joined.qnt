// Compose the endpoint/session model and the daemon at job_started.
// The second lease represents unrelated work on this same connection.
module Joined {
  import Protocol as API from "./Protocol"
  const question: API::Publication
  const openedForQuestion: bool
  const reply: int
  const answerText: int
  const period: int
  const duration: int
  const peer: int
  const limit: int
  const worker: int
  const other: int
  const branchTip: int
  import Resume(q = question, replyId = reply, text = answerText, files = Map(question.origin -> question.session),
    agents = Set(question.harness), life = duration, claimant = worker) as R from "./Resume"
  import Connection(period = period, notifyDelay = 1, rate = 1, ids = Set(reply+3,peer)) as C from "./Connection"
  import Poll(period = period,window = 0) as D from "./Poll"
  import Transport(timeout = 2,retries = 2,firstDelay = 1,lifetime = duration,pingEvery = 30,pongWait = 10) as T from "./Transport"
  var attempt: T::Wire
  import Pipeline(lifetime = duration,idleLimit = limit,workerIds = Set(worker,other),
    target = { explicit: 0, baseBranch: 8, defaultBranch: 9, existing: question.pr != 0,
               originalDraft: question.pr != 0, questionDraft: openedForQuestion, source: question.origin }) as P from "./Pipeline"
  pure val backoffs = 2
  var attached: bool
  action init = all { peer != reply+3, R::init, C::init, D::init, T::init, attempt' = T::empty, P::init, attached' = false }
  action keepR = all { R::child' = R::child, R::local' = R::local, R::clock' = R::clock, R::code' = R::code, R::input' = R::input }
  action keepC = all { C::client' = C::client, C::event' = C::event, C::old' = C::old, C::which' = C::which }
  action keepP = all { P::sys' = P::sys, P::prev' = P::prev, P::verb' = P::verb }
  action keepT = all { T::wire' = T::wire, T::prev' = T::prev, T::event' = T::event }
  action keepU = attempt' = attempt
  action keepD = all { D::timer' = D::timer, keepU }
  action open = all {
    not(attached), C::open, keepD, keepT, keepP, attached' = attached,
    if (question.branch != 0 and branchTip > question.commitId) R::advanceBranch(branchTip)
    else all {
      branchTip == question.commitId,
      R::perform("branch",{ ...R::local, tip: branchTip })
    }
  }
  val polling = C::client.busy
  val coalescing = C::client.follow
  val scheduledWake = C::client.wakeAt >= 0
  val suppressed = C::event == "ignore" and C::client.socket and C::old.notices == C::client.notices
  action notify = all { C::notice(C::client.epoch,true), keepD, keepT, keepP, keepR, attached' = attached }
  val claimDue = C::willing(C::client) and (C::client.scheduled or C::client.clock.lastTry < 0 or
    C::client.clock.time+1-C::client.clock.lastTry >= period or
    (C::client.wakeAt >= 0 and C::client.clock.time+1 >= C::client.wakeAt))
  action beforePulse = all { not(attached), not(claimDue), pulse, keepU, keepT, keepP, keepR, attached' = attached }
  action pulse = all { C::tick, D::tick(C::willing(C::client), C::client.scheduled or
    (C::client.wakeAt >= 0 and C::client.clock.time+1 >= C::client.wakeAt)) }
  action claim = all { not(attached), claimDue, pulse, keepU, T::begin(T::Acquire,0), keepP, keepR, attached' = attached }
  action emptyGrant = all { not(attached), C::answer(Set(),true), T::answered(200), keepD, keepP, keepR, attached' = attached }
  action grant = all { not(attached), C::client.busy, R::acquire, T::answered(200),
    C::answer(Set(reply+3,peer),false), keepD, keepP, attached' = attached }
  action beforeStart(a: bool): bool = all { not(attached), not(C::client.busy), C::client.held.contains(R::child.latest.eid),
    C::up(C::client), a, keepC, keepP, keepD, keepT, attached' = attached }
  action attach = all {
    not(attached), C::up(C::client), R::continues, R::child.phase == API::Running, R::sameSession,
    R::local.entries == List((reply,answerText)), R::local.tip == branchTip,
    P::change("continue", { ...P::sys, cp: R::child, now: R::clock,
      worker: { ...P::unassigned, id: R::child.latest.eid, lease: R::local.token,
        worker: worker, stage: "work", hasSession: true, ws: true, startedAck: true, group: P::spawn(R::clock),
        data: { ...API::blank, branch: question.branch, harness: R::local.harness, session: R::local.session },
        io: P::applyIO(P::applyIO(P::initialIO,P::Launch),P::Session),
        workspaceBase: R::local.base, tip: R::local.base, fetched: Set(R::local.base) },
      forge: { ...P::f, head: branchTip, ancestors: Set(R::local.base,branchTip) } }),
    keepR,keepC,keepT,keepD,attached' = true
  }
  action fork(a: bool): bool = all { attached, a, keepR, keepC, keepD, keepT, attached' = attached }
  action onWire(a: bool,b: bool,c: bool): bool = all { attached, a, b, c, keepD, keepR, attached' = attached }
  action queue = onWire(P::enqueue,C::queue(P::w.id),keepT)
  action send = all { C::up(C::client), onWire(P::send,keepC,
    T::begin(if (P::conn.msg.op == API::Upload) T::File else T::Report, P::w.id)) }
  action transact = fork(P::transaction)
  // Loss and timeout exhaustion close the request path rather than leaving
  // the journal transmitting on a dead connection.
  val probeDue = T::wire.socket and T::wire.pong >= 0 and T::wire.now+1 >= T::wire.pong
  val finalTimeout = T::wire.phase == "waiting" and T::wire.now+1 >= T::wire.deadline and T::wire.count >= backoffs
  val renewing = attempt.phase == "waiting" or attempt.phase == "backoff"
  val renewCutoff = renewing and (attempt.now+1 >= attempt.expiry or
    (attempt.phase == "waiting" and attempt.now+1 >= attempt.deadline and attempt.count >= backoffs))
  action elapsed = all { attached, not(probeDue or finalTimeout or renewCutoff), pulse, T::second,
    attempt' = T::advanceRequest(attempt,backoffs), P::elapse(1), keepR, attached' = attached }
  action checkpointBytes = onWire(keepP,keepC,T::progress)
  action pong = all { attached, T::pong, keepP, keepC, keepD, keepR, attached' = attached }
  action timedOut = all { T::wire.phase == "backoff", fork(P::retryableFailure) }
  action retry = all { C::up(C::client), onWire(P::send,keepC,T::retry) }
  action retryAgain = all { T::wire.count < backoffs, onWire(P::retryableFailure,keepC,T::temporary) }
  action exhausted = all { T::wire.count >= backoffs, onWire(P::disconnect(false,false),C::failLink(false),T::temporary) }
  action expiredOnWire = all {
    attached, probeDue or finalTimeout or renewCutoff,
    if (renewCutoff) T::act("loss",T::offline({ ...T::wire, now: T::wire.now+1 })) else T::second,
    attempt' = T::offline({ ...attempt, now: attempt.now+1 }),
    D::tick(false,false),
    C::act("loss",0,{ ...C::client, socket: false, responsive: false,
      busy: false, resolved: C::client.resolved+(if (C::client.busy) 1 else 0),
      clock: C::pulse(C::client.clock,period,false,false) }),
    P::change("disconnect",{ ...P::sys, now: P::n+1,
      net: { ...P::conn, socket: false, responsive: false, confirmed: false, wire: "idle", code: "" },
      worker: { ...P::w, io: P::applyIO(P::w.io,P::Interrupt) } }),
    keepR, attached' = attached
  }
  action reopen = onWire(P::reopen,C::open,keepT)
  action otherLease = onWire(keepP,C::confirm(peer,false),keepT)
  // The retained checkpoint or finish stays in T while the renewal has its own retry clock.
  action renewal(a: bool,b: bool,updated: T::Wire): bool = all {
    attached, a, b, attempt' = updated, keepT, keepR, D::timer' = D::timer, attached' = attached
  }
  action requestRenew = all {
    not(renewing), T::wire.phase == "idle" or T::wire.phase == "down",
    renewal(P::issueRenew,keepC,{ ...T::empty, kind: T::Extend, payload: P::w.lease,
      now: P::n, expiry: P::cp.latest.deadline, deadline: P::n+2, phase: "waiting" })
  }
  action acceptRenew = all { attempt.phase == "waiting", fork(P::decideRenew(true)) }
  action retryRenew = all {
    P::conn.wire == "renew" or P::conn.wire == "renewReply",
    attempt.phase == "backoff", attempt.now >= attempt.retryAt,
    renewal(P::channel("renewRequest",{ ...P::conn, wire: "renew", code: "" }),keepC,T::retried(attempt,2))
  }
  action confirm = renewal(P::receiveRenew,C::confirm(P::w.id,false),{ ...attempt, phase: "idle", disposition: "answered" })
  action renewed = all { C::up(C::client), renewal(P::receiveRenew,keepC,{ ...attempt, phase: "idle", disposition: "answered" }) }

  action replay = all { C::up(C::client), T::wire.pending, C::client.replay.contains(P::w.id),
    onWire(P::send,keepC,T::restored) }
  action restoreIdle = all { C::up(C::client), not(T::wire.pending), onWire(keepP,keepC,T::restored) }
  action deliver = all {
    P::conn.code != "missing", P::conn.code != "lease_expired", P::conn.code != "not_connected",
    onWire(P::deliver,C::reportAck(P::w.id),T::answered(200))
  }
  // The refusal is not a delivery acknowledgement. Retain the report head
  // and reconnect before replay; a lease renewal can distinguish expiry
  // from replacement.
  action refuse = all {
    P::conn.wire == "response", Set("lease_expired","not_connected").contains(P::conn.code),
    onWire(P::disconnect(false,false),C::failLink(false),T::act("loss",T::offline(T::wire)))
  }
  invariant renewBound = attempt.count <= backoffs and
    ((renewing and attempt.count > 0) implies attempt.now < attempt.expiry) and (renewing implies
    (attempt.kind == T::Extend and attempt.payload == P::w.lease and
      (P::conn.wire == "renew" or P::conn.wire == "renewReply")))
  invariant coherent = and {
    C::client.clock == D::timer, C::linkSafe, D::deadline, T::payloadImmutable, T::bounded,
    (attached implies (R::once and R::sameSession and R::continues and P::baseSafety and
      P::w.id == R::child.latest.eid and P::w.lease == R::local.token and
      P::conn.pending == C::client.pending.contains(P::w.id))),
    (P::conn.wire == "request" and T::wire.phase != "backoff" implies (C::up(C::client) and T::wire.phase == "waiting"))
  }
  action workspace = beforeStart(R::createWorkspace)
  action read = beforeStart(R::read(worker,question.origin))
  action restore = beforeStart(R::restore(question.harness))
  action answer = beforeStart(R::answer)
  action mark = beforeStart(R::mark)
  action started = beforeStart(R::reportStart)
  action runEnd = fork(P::ended(API::InputRequired,true))
  action settle = fork(P::stopped)
  action kill = fork(P::kill)
  action uploaded = fork(P::uploaded)
  action write = fork(P::writeR2)
  action publisherSession = fork(P::publisherSession)
  action publish = fork(P::publisher)
  action build(k: int): bool = fork(P::built(k))
  action checkpoint = fork(P::checkpoint)
  action push = fork(P::push)
  action conflict = fork(P::conflict(branchTip+10))
  action pushed = fork(P::pushed)
  action pr = fork(P::ensurePR)
  action prAck = fork(P::prAnswered)
  action verify = fork(P::verifyPR)
  action destroy = fork(P::destroy)
  action store = fork(P::storeResult)
  action detect = fork(P::detect)
  action resumeRun = fork(P::restartRun)
  action stop = fork(P::requestCancel)
  action honour = fork(P::honourStop)
  action cancelledRun = fork(P::cancelledRun)
  action connect = any { open, notify, beforePulse, claim, emptyGrant, grant }
  action continueSession = any { workspace, read, restore, answer, mark, started, attach }
  action transfer = any { queue, send, transact, elapsed, checkpointBytes, pong, timedOut, retry, retryAgain,
    exhausted, expiredOnWire }
  action confirmations = any { reopen, otherLease, requestRenew, acceptRenew, retryRenew, confirm, renewed,
    replay, restoreIdle, deliver, refuse }
  action publication = any { uploaded, write, publish, build(P::f.head+1), checkpoint, push, conflict, pushed,
    pr, prAck, verify, destroy, store }
  action supervise = any { runEnd, settle, kill, detect, resumeRun, stop, honour, cancelledRun }
  action step = any { connect, continueSession, transfer, confirmations, publication, supervise, publisherSession }
  val continuing = attached and P::w.workspaceBase == question.commitId and P::f.head == branchTip
  val deferred = T::wire.phase == "down" and C::client.pending.contains(P::w.id) and P::conn.pending
  val waitingForPeer = not(C::up(C::client)) and C::client.due == Set(peer)
  val recovered = P::g.resumes == 1 and P::g.leader
  val askedAgain = P::cp.comment and P::cp.finalData.origin == P::w.id and P::f.draft and P::confirmedOnForge and
    P::cp.finalData.harness == question.harness and P::cp.finalData.session == question.session and
    (question.branch != 0 implies P::cp.finalData.branch == question.branch)
  val cancelled = P::cp.phase == API::Ended(API::Cancelled) and P::f.pushed == 0
}
