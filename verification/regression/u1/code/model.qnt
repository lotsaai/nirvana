// -*- mode: Bluespec; -*-
/**
 * U1 code model (S3, code-first): what nirvanad does to its lease, session and result settlement state in
 * control.db at source revision cd2e984cc73e3bac37ab73fa33afdd16c0b226a7. Written from the code, not from the
 * design intent: where the code and the frozen properties (props.qnt) disagree, this model keeps the code.
 *
 * Every name of spec/u1/OBSERVABLE.tsv is declared here with the type given there, so an unchanged copy of the
 * frozen props.qnt and instance modules imports this module.
 *
 * Granularity (anchors.tsv binds every guard and update operator to its source lines):
 * - One engine action is one SQLite BEGIN IMMEDIATE transaction of tasks.ts or sessions.ts (types.ts:7; census
 *   C-M146..C-M152; physical test C-S001 holds): claim, renew, openSession, ingestEvents, cancel, sweep. Their writes
 *   commit together, so no other transaction sees a part of one; each write and guard inside is a named operator.
 * - The clock is read once inside each transaction after the write lock (types.ts:26-31, C-P026), so `now` is constant
 *   within an action; it moves only in env_clock, to any value in 0..MAX_TIME, back or forward (SWITCHES clock_steps).
 * - A worker frame or admin request and the transaction its handler runs are dispatched together: the handler calls
 *   the transaction synchronously (server.ts:314-344, 421-423) and Bun runs one handler at a time (C-S008 holds).
 *   So each env_* action (the stimulus) is carried by the engine_* action (the code's response) it calls.
 * - The sweeper tick (server.ts:218-226, setInterval at server.ts:531) is an environment timer: env_sweepTick fires
 *   at any time and runs engine_sweep.
 *
 * Environment freedoms (nondet, no narrower than the code): frames carry any worker of the instance (the worker id is
 * the authenticated connection's, server.ts:308), any task id of the instance or an unknown one (UNKNOWN_TASK), any
 * lease id and session id of the instance (an id with no row is an unknown id), any non-empty list of event ids of
 * EVENT_IDS (repeats allowed) with any subset of result items and any result payload status; a new lease takes any id with no row
 * (newId(), tasks.ts:116); the claim's worker admission checks (worker online, tags, runners, capacity,
 * tasks.ts:100-115) and the session runner checks (sessions.ts:36-43) pass or fail by the environment's hello and
 * frame contents (nondet `admit`, `runnerOk`); the clock steps to any value.
 *
 * Abstractions (NOTES.md): createTask is init (every task exists queued with attempts 0); the database's unique
 * indexes are not modelled as rollbacks (SWITCHES db_unique_indexes: a state they would refuse stays visible); the
 * `waiting` statuses have no writer in packages/nirvanad and are left out; timestamps other than expiresAt, event ts
 * and payload content other than the result status, workers, followers, offers and declines are left out (no write to
 * the in-scope state).
 *
 * Ghost state as in OBSERVABLE.tsv (prev*, lastReq, lastBatch) plus `outcome`, the code branch the last request took
 * (the Fail reason or the success branch), so every branch has an observation (ob_*).
 *
 * S6-U04 scratch (spec/NOTES.md): an admin read (env_read: task.get, which returns the task and its session) as an
 * explicit step; reply ghosts `replyTask`/`replySess` (the task and session status a reply carries: a read, claim's
 * not_queued detail, cancel's bad_state detail); history ghosts `shownExp` (leases some reply or read has shown
 * ended) and `shownFail` (tasks some reply or read has shown failed) with their pre-step copies; and two switches,
 * both false at cd2e984: EXPIRE_ON_REQUEST (claim, cancel and reads record the dead leases they see, as RA) and
 * RECORD_ON_REFUSAL (the holder guard's lease_expired refusal records the expiry in its transaction). RA' = both.
 *
 * S4-U09 (fixed-baseline conformance): copy of S2-U17's code/model.qnt with one fidelity correction, engine_read
 * records the dead leases before it looks the task up (server.ts task.get runs expire() first), so a read of an
 * unknown task id writes what the expiry check writes. Found by the S4-U09 driver (NOTES.md, TICKETS.md T1).
 *
 * R4-U01 (seq-free code, ROLLBACK-S8-S2-seq.md; frozen spec manifest 4f372ce8): only the seq sites changed. Events
 * carry worker-made ids drawn from EVENT_IDS (compared with == only); `events` is a list in storage (rowid) order;
 * sessions have no cursor; `lastBatch` replaces `lastSeqs`. session_events (sessions.ts:80-136) first refuses, with
 * nothing stored or acked, a batch carrying an id stored under another session (bad_frame, owner decision
 * 2026-12-20, design v0.md section 5; R4-U01 finding F1 fixed; G_ingestForeignId), then takes, in batch order, every
 * item whose id is not stored and not taken earlier in the batch, cut after the first result (`takeItems`); nothing
 * to take is a pure replay (ack_replay, no holder guard). The `gap` branch is gone. Every other action, guard and
 * switch is unchanged.
 */
module model {
  // ---------------------------------------------------------------- constants (instance modules fix them)
  const TASKS: Set[int]        // task ids (createTask: init); never NO_ID or UNKNOWN_TASK
  const WORKERS: Set[int]      // worker ids of authenticated connections (server.ts:308)
  const SESSION_IDS: Set[int]  // session ids a worker may choose (sessions.ts:26)
  const LEASE_IDS: Set[int]    // lease ids newId() may return (tasks.ts:116)
  const EVENT_IDS: Set[int]    // event ids (UUID v7 made by the worker, frames.ts:59); compared with == only, never ordered
  const TTL: int               // leaseTtlMs (server.ts:109, passed at server.ts:315 and 322), positive (tasks.ts:76-78)
  const MAX_TIME: int          // the clock takes values 0..MAX_TIME
  const MAX_ATTEMPTS: int      // the sweep's maxAttempts (tasks.ts:183, opts.maxAttempts from server.ts:220)
  // S6-U01 scratch: the clock value at init, hardcoded 0 in S3-U01/spec/model.qnt:290, 295 (now a constant)
  const NOW0: int
  // S6-U04 scratch: repair switches (false, false = the code at cd2e984)
  const EXPIRE_ON_REQUEST: bool
  const RECORD_ON_REFUSAL: bool
  const OPEN_RECORD: int // S6-U04: which session_open lease_expired refusals record the expiry (0 none, 1 new ids, 2 all)

  // ---------------------------------------------------------------- types (as in OBSERVABLE.tsv and spec/u1/model.qnt)
  type TaskStatus = TQueued | TLeased | TRunning | TDone | TFailed | TCancelled
  type ReleaseReason = RNull | RCompleted | RFailed | RCancelled | RExpired
  type SessionStatus = SRunning | SCompleted | SFailed | SAborted | SInterrupted
  // status field of an event payload: PNone for an item that is not a result, PBad for a result payload whose status
  // is not completed, failed or aborted (terminalStatus, sessions.ts:11-15)
  type Payload = PNone | PCompleted | PFailed | PAborted | PBad
  type ReqKind = KInit | KClaim | KRenew | KOpen | KIngest | KCancel | KSweep | KClock | KIdle | KRead
  type Task = { status: TaskStatus, attempts: int }
  type Lease = {
    created: bool, taskId: int, workerId: int, expiresAt: int, released: bool, releaseReason: ReleaseReason,
    attempt: int,
  }
  type Session = {
    opened: bool, taskId: int, leaseId: int, workerId: int, status: SessionStatus,
    result: Payload,
  }
  type Event = { id: int, sessionId: int, isResult: bool, payload: Payload }
  type Req = { kind: ReqKind, worker: int, task: int, lease: int, session: int }

  // ---------------------------------------------------------------- state
  var tasks: int -> Task          // control.db tasks (status, attempts)
  var leases: int -> Lease        // control.db leases (attempt: ghost, tasks.attempts written by the inserting claim)
  var sessions: int -> Session    // control.db sessions
  var events: List[Event]          // control.db events
  var now: int                    // the control plane's clock (readClock, types.ts:31)
  var prevTasks: int -> Task      // ghost: tasks before the last step
  var prevLeases: int -> Lease    // ghost: leases before the last step
  var prevSessions: int -> Session // ghost: sessions before the last step
  var prevEvents: List[Event]      // ghost: events before the last step
  var prevNow: int                // ghost: the clock read by the last step
  var lastReq: Req                // ghost: the request the last step handled
  var lastBatch: List[int]        // ghost: the event ids of the session_events batch the last step handled, in batch order
  var outcome: str                // ghost: the code branch the last request took (Fail reason or success branch)
  // S6-U04 ghosts (observations; see the module comment)
  var replyTask: Set[TaskStatus]    // the task status the last reply carried (empty: none)
  var replySess: Set[SessionStatus] // the session status(es) the last reply carried (empty: none)
  var shownExp: Set[int]            // leases some reply or read has shown ended (expired), ever
  var prevShownExp: Set[int]        // shownExp before the last step
  var shownFail: Set[int]           // tasks some reply or read has shown failed, ever
  var prevShownFail: Set[int]       // shownFail before the last step

  // ---------------------------------------------------------------- functional layer
  pure val NO_ID = 0
  pure val UNKNOWN_TASK = -1 // a task id a frame or admin request names that has no tasks row
  pure val BIG = 1000000
  pure val NO_LEASE: Lease = {
    created: false, taskId: NO_ID, workerId: NO_ID, expiresAt: 0, released: false, releaseReason: RNull, attempt: 0,
  }
  pure val NO_SESSION: Session = {
    opened: false, taskId: NO_ID, leaseId: NO_ID, workerId: NO_ID, status: SRunning, result: PNone,
  }
  pure val PAYLOADS = Set(PCompleted, PFailed, PAborted, PBad)

  pure def maxInt(a: int, b: int): int = if (a > b) a else b
  pure def minOf(s: Set[int], dflt: int): int = s.fold(dflt, (a, b) => if (b < a) b else a)

  // task row lookup by id (tasks.ts:87-88, tasks.ts:156-157, holder.ts:17-18): the row exists
  pure def G_taskExists(t: int): bool = TASKS.contains(t)

  // the task's unreleased leases (tasks.ts:89-93 and tasks.ts:160-164: and(eq(leases.taskId), isNull(releasedAt)))
  pure def activeLeases(ls: int -> Lease, t: int): Set[int] =
    LEASE_IDS.filter(i => ls.get(i).created and not(ls.get(i).released) and ls.get(i).taskId == t)
  // `.get()` returns one row; with C1 there is at most one, otherwise the model takes the smallest id
  // (SWITCHES active_lease_pick)
  pure def activeLease(ls: int -> Lease, t: int): int = {
    val a = activeLeases(ls, t)
    if (a == Set()) NO_ID else minOf(a, BIG)
  }

  // ---- holder guard (holder.ts:13-28), shared by renew, openSession and ingestEvents
  // holder.ts:19-20: the lease row exists and belongs to this task and this worker
  pure def G_holderOwns(ls: int -> Lease, t: int, w: int, l: int): bool = and {
    LEASE_IDS.contains(l),
    ls.get(l).created,
    ls.get(l).taskId == t,
    ls.get(l).workerId == w,
  }
  // holder.ts:23: releasedAt is not null
  pure def G_holderReleased(ls: int -> Lease, l: int): bool = ls.get(l).released
  // holder.ts:26: expiresAt <= now
  pure def G_holderExpired(ls: int -> Lease, clock: int, l: int): bool = ls.get(l).expiresAt <= clock
  // the holder guard's verdict: "ok" or the Fail reason (stale_lease split by its branch)
  pure def holderCheck(ls: int -> Lease, clock: int, t: int, w: int, l: int): str =
    if (not(G_taskExists(t))) "no_such_task"
    else if (not(G_holderOwns(ls, t, w, l))) "stale_lease:foreign"
    else if (G_holderReleased(ls, l)) "stale_lease:released"
    else if (G_holderExpired(ls, clock, l)) "lease_expired"
    else "ok"

  // ---- claim (tasks.ts:80-134)
  // tasks.ts:94: the task's active lease is this worker's and the task is leased or running
  pure def G_claimHolderBusy(k: Task, ls: int -> Lease, act: int, w: int): bool = and {
    act != NO_ID,
    ls.get(act).workerId == w,
    k.status == TLeased or k.status == TRunning,
  }
  // tasks.ts:96: that lease is expired (lease_expired); otherwise the claim is a replay (tasks.ts:97)
  pure def G_claimReplayExpired(ls: int -> Lease, clock: int, act: int): bool = ls.get(act).expiresAt <= clock
  // tasks.ts:99: only a queued task is leased (not_queued otherwise)
  pure def G_claimQueued(k: Task): bool = k.status == TQueued
  // tasks.ts:116: newId() returns an id with no row
  pure def G_freshLeaseId(ls: int -> Lease, id: int): bool = LEASE_IDS.contains(id) and not(ls.get(id).created)
  // tasks.ts:116-127 (insert, expiresAt = now + ttlMs at tasks.ts:117); attempt is the ghost tasks.attempts + 1
  pure def U_claimInsertLease(ls: int -> Lease, id: int, t: int, w: int, clock: int, attempt: int): int -> Lease =
    ls.set(id, {
      created: true, taskId: t, workerId: w, expiresAt: clock + TTL, released: false, releaseReason: RNull,
      attempt: attempt,
    })
  // tasks.ts:128-131: status leased, attempts + 1
  pure def U_claimTaskLeased(ts: int -> Task, t: int): int -> Task =
    ts.setBy(t, k => { status: TLeased, attempts: k.attempts + 1 })

  // ---- renew (tasks.ts:137-150)
  // tasks.ts:146-147: expiresAt = max(expiresAt, now + ttlMs)
  pure def U_renewExpiry(ls: int -> Lease, l: int, clock: int): int -> Lease =
    ls.setBy(l, x => { ...x, expiresAt: maxInt(x.expiresAt, clock + TTL) })

  // ---- openSession (sessions.ts:22-63)
  // sessions.ts:30: the id exists for another task, worker or lease (conflict)
  pure def G_openConflict(ex: Session, t: int, w: int, l: int): bool =
    ex.opened and (ex.leaseId != l or ex.workerId != w or ex.taskId != t)
  // sessions.ts:35: the id exists (replay)
  pure def G_openReplay(ex: Session): bool = ex.opened
  // sessions.ts:45: the lease already has a session (conflict)
  pure def G_openLeaseTaken(ss: int -> Session, l: int): bool =
    SESSION_IDS.exists(y => ss.get(y).opened and ss.get(y).leaseId == l)
  // sessions.ts:57-68: insert, status running (column default)
  pure def U_openInsert(ss: int -> Session, x: int, t: int, w: int, l: int): int -> Session =
    ss.set(x, { opened: true, taskId: t, leaseId: l, workerId: w, status: SRunning, result: PNone })
  // sessions.ts:60: leased -> running, any other status left as it is
  pure def U_openTaskRunning(ts: int -> Task, t: int): int -> Task =
    ts.setBy(t, k => if (k.status == TLeased) { ...k, status: TRunning } else k)

  // ---- ingestEvents (sessions.ts:80-139)
  // sessions.ts:87: the session row exists
  pure def G_ingestSessionExists(s: Session): bool = s.opened
  // sessions.ts:88: same worker and lease as the session row (stale_lease otherwise)
  pure def G_ingestOwner(s: Session, w: int, l: int): bool = s.workerId == w and s.leaseId == l
  // an item with id `i` is in `l` (ids compared with == only)
  pure def hasId(l: List[Event], i: int): bool = l.select(e => e.id == i) != []
  // `l` holds an item of type result
  pure def hasResult(l: List[Event]): bool = l.select(e => e.isResult) != []
  // sessions.ts:89-101: some id of the batch is stored under a session other than `x` (the lookup has no session
  // filter; refusal bad_frame at sessions.ts:100, before anything is taken or the holder guard runs)
  pure def G_ingestForeignId(evs: List[Event], x: int, batch: List[int]): bool =
    batch.select(i => evs.select(e => e.id == i and e.sessionId != x) != []) != []
  // sessions.ts:101-109: the items to store, in batch order: each whose id is not stored (any session; after the
  // refusal above only the frame's own session can hold one) and not taken earlier in the batch, cut after the first
  // result item
  pure def takeItems(evs: List[Event], x: int, batch: List[int], results: Set[int], pay: Payload): List[Event] =
    batch.foldl([], (acc, i) =>
      if (hasResult(acc) or hasId(evs, i) or hasId(acc, i)) acc
      else acc.append({ id: i, sessionId: x, isResult: results.contains(i), payload: if (results.contains(i)) pay else PNone }))
  // sessions.ts:112: something to store (a pure replay acks the stored ids otherwise, no write, no holder guard)
  pure def G_ingestFresh(todo: List[Event]): bool = todo != []
  // sessions.ts:115: the session is running (stale_lease otherwise)
  pure def G_ingestRunning(s: Session): bool = s.status == SRunning
  // sessions.ts:116-118: the taken result item's payload status is not terminal (bad_terminal)
  pure def G_ingestBadTerminal(term: bool, pay: Payload): bool = term and pay == PBad
  // sessions.ts:119: one events row per taken item, appended in batch order (storage order = rowid)
  pure def U_ingestEvents(evs: List[Event], todo: List[Event]): List[Event] = evs.concat(todo)
  // the session status of a terminal payload (sessions.ts:97, 106)
  pure def sessionStatusOf(p: Payload): SessionStatus =
    if (p == PCompleted) SCompleted else if (p == PFailed) SFailed else SAborted
  // sessions.ts:106: status and result from the payload
  pure def U_settleSession(s: Session, pay: Payload): Session = { ...s, status: sessionStatusOf(pay), result: pay }
  // sessions.ts:107-110: the named lease released completed (completed) or failed (otherwise)
  pure def U_settleLease(ls: int -> Lease, l: int, done: bool): int -> Lease =
    ls.setBy(l, k => { ...k, released: true, releaseReason: if (done) RCompleted else RFailed })
  // sessions.ts:111-114: the session's task done (completed) or failed (otherwise)
  pure def U_settleTask(ts: int -> Task, t: int, done: bool): int -> Task =
    ts.setBy(t, k => { ...k, status: if (done) TDone else TFailed })

  // ---- cancel (tasks.ts:153-175)
  // tasks.ts:158: a cancelled task is a replay
  pure def G_cancelReplay(k: Task): bool = k.status == TCancelled
  // tasks.ts:159: done or failed is bad_state (the stored status, not the clock)
  pure def G_cancelBadState(k: Task): bool = k.status == TDone or k.status == TFailed
  // tasks.ts:166-169: the active lease's running sessions aborted
  pure def U_cancelSessions(ss: int -> Session, act: int): int -> Session =
    SESSION_IDS.mapBy(y => {
      val s = ss.get(y)
      if (act != NO_ID and s.opened and s.leaseId == act and s.status == SRunning) { ...s, status: SAborted } else s
    })
  // tasks.ts:170: the active lease released cancelled (whether or not it is past its expiresAt)
  pure def U_cancelLease(ls: int -> Lease, act: int): int -> Lease =
    LEASE_IDS.mapBy(i => if (act != NO_ID and i == act) { ...ls.get(i), released: true, releaseReason: RCancelled } else ls.get(i))
  // tasks.ts:172: the task cancelled
  pure def U_cancelTask(ts: int -> Task, t: int): int -> Task = ts.setBy(t, k => { ...k, status: TCancelled })

  // ---- sweep (tasks.ts:182-205)
  // tasks.ts:187-191: every unreleased lease with expiresAt <= now
  pure def G_sweepDead(ls: int -> Lease, clock: int): Set[int] =
    LEASE_IDS.filter(i => ls.get(i).created and not(ls.get(i).released) and ls.get(i).expiresAt <= clock)
  // tasks.ts:194: released expired
  pure def U_sweepLeases(ls: int -> Lease, dead: Set[int]): int -> Lease =
    LEASE_IDS.mapBy(i => if (dead.contains(i)) { ...ls.get(i), released: true, releaseReason: RExpired } else ls.get(i))
  // tasks.ts:195-198: the lease's running sessions interrupted
  pure def U_sweepSessions(ss: int -> Session, dead: Set[int]): int -> Session =
    SESSION_IDS.mapBy(y => {
      val s = ss.get(y)
      if (s.opened and dead.contains(s.leaseId) and s.status == SRunning) { ...s, status: SInterrupted } else s
    })
  // tasks.ts:199-200: the lease's task queued, or failed once attempts >= maxAttempts; the WHERE does not read the
  // current status
  pure def U_sweepTasks(ts: int -> Task, ls: int -> Lease, dead: Set[int]): int -> Task =
    TASKS.mapBy(t => {
      val k = ts.get(t)
      if (dead.exists(i => ls.get(i).taskId == t)) { ...k, status: if (k.attempts >= MAX_ATTEMPTS) TFailed else TQueued }
      else k
    })

  // ---- reported statuses (OBSERVABLE reportTask, reportSession): at cd2e984 the control plane reports the stored
  // status: getTask and listTasks return the row (tasks.ts:53-73), dispatch reads stored queued (server.ts:183),
  // cancel judges the stored status (tasks.ts:158-159), task.get, transcript.read and transcript.follow return the
  // stored session status (server.ts:396, 450, 464). The lease, clock and expiry are not consulted. With
  // EXPIRE_ON_REQUEST (RA, RA') a read runs the expiry check first and returns the stored status after it.
  pure def reportTask(ts: int -> Task, ls: int -> Lease, clock: int, t: int): TaskStatus =
    if (not(TASKS.contains(t))) TCancelled
    else if (EXPIRE_ON_REQUEST) U_sweepTasks(ts, ls, G_sweepDead(ls, clock)).get(t).status
    else ts.get(t).status
  pure def reportSession(ls: int -> Lease, ss: int -> Session, clock: int, x: int): SessionStatus =
    if (not(SESSION_IDS.contains(x))) SRunning
    else if (EXPIRE_ON_REQUEST) U_sweepSessions(ss, G_sweepDead(ls, clock)).get(x).status
    else ss.get(x).status
  // the task's dead leases at `clock` when EXPIRE_ON_REQUEST (the per-task expiry of claim and cancel, as RA)
  pure def deadOf(ls: int -> Lease, clock: int, t: int): Set[int] =
    if (EXPIRE_ON_REQUEST) G_sweepDead(ls, clock).filter(i => ls.get(i).taskId == t) else Set()

  // ---- S6-U04 observation ghosts: what a reply shows. A lease is shown ended by a lease_expired reply naming it
  // (renew, session_open, session_events), and by a claim, cancel or read of its task whose reply says the task is
  // not leased or running, or that issued a new lease (claim leased) or refused the holder lease_expired.
  pure def obsEnded(ls: int -> Lease, req: Req, out: str, rt: Set[TaskStatus]): Set[int] = {
    val viaGuard =
      if (out == "lease_expired" and Set(KRenew, KOpen, KIngest).contains(req.kind) and LEASE_IDS.contains(req.lease)) Set(req.lease)
      else Set()
    val act = if (TASKS.contains(req.task) and Set(KClaim, KCancel, KRead).contains(req.kind)) activeLeases(ls, req.task) else Set()
    val shows = or {
      req.kind == KClaim and (out == "lease_expired" or out == "leased"),
      rt != Set() and rt.intersect(Set(TLeased, TRunning)) == Set(),
    }
    viaGuard.union(if (shows) act else Set())
  }
  pure def obsFailed(req: Req, rt: Set[TaskStatus]): Set[int] =
    if (TASKS.contains(req.task) and rt == Set(TFailed)) Set(req.task) else Set()

  // ---------------------------------------------------------------- actions
  // one committed (or refused) transaction with its reply: the next table contents; the clock unchanged
  action commitR(
    t2: int -> Task, l2: int -> Lease, s2: int -> Session, e2: List[Event], req: Req, batch: List[int], out: str,
    rt: Set[TaskStatus], rs: Set[SessionStatus],
  ): bool = all {
    tasks' = t2,
    leases' = l2,
    sessions' = s2,
    events' = e2,
    now' = now,
    prevTasks' = tasks,
    prevLeases' = leases,
    prevSessions' = sessions,
    prevEvents' = events,
    prevNow' = now,
    lastReq' = req,
    lastBatch' = batch,
    outcome' = out,
    replyTask' = rt,
    replySess' = rs,
    shownExp' = shownExp.union(obsEnded(leases, req, out, rt)),
    prevShownExp' = shownExp,
    shownFail' = shownFail.union(obsFailed(req, rt)),
    prevShownFail' = shownFail,
  }
  action commitO(t2: int -> Task, l2: int -> Lease, s2: int -> Session, e2: List[Event], req: Req, batch: List[int], out: str): bool =
    commitR(t2, l2, s2, e2, req, batch, out, Set(), Set())
  // a request whose transaction writes nothing (a Fail, a replay or an ack)
  action refuse(req: Req, batch: List[int], out: str): bool = commitO(tasks, leases, sessions, events, req, batch, out)
  // the holder guard's Fail `h`; with RECORD_ON_REFUSAL a lease_expired refusal records lease `l`'s expiry as the
  // expiry check does (S6-U04 RA' part R)
  action refuseHolder(req: Req, batch: List[int], h: str, l: int): bool =
    if (RECORD_ON_REFUSAL and h == "lease_expired")
      commitO(U_sweepTasks(tasks, leases, Set(l)), U_sweepLeases(leases, Set(l)), U_sweepSessions(sessions, Set(l)), events, req, batch, h)
    else refuse(req, batch, h)

  action init = all {
    tasks' = TASKS.mapBy(_ => { status: TQueued, attempts: 0 }),
    leases' = LEASE_IDS.mapBy(_ => NO_LEASE),
    sessions' = SESSION_IDS.mapBy(_ => NO_SESSION),
    events' = [],
    now' = NOW0,
    prevTasks' = TASKS.mapBy(_ => { status: TQueued, attempts: 0 }),
    prevLeases' = LEASE_IDS.mapBy(_ => NO_LEASE),
    prevSessions' = SESSION_IDS.mapBy(_ => NO_SESSION),
    prevEvents' = [],
    prevNow' = NOW0,
    lastReq' = { kind: KInit, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID },
    lastBatch' = [],
    outcome' = "init",
    replyTask' = Set(),
    replySess' = Set(),
    shownExp' = Set(),
    prevShownExp' = Set(),
    shownFail' = Set(),
    prevShownFail' = Set(),
  }

  // claim transaction (tasks.ts:80-134). `admit`: the worker admission checks of tasks.ts:100-115 (worker online,
  // required tags, runner, used < slots) pass; the environment decides them by hello (server.ts:256-259).
  action engine_claim(t: int, w: int, admit: bool, id: int): bool = {
    val req = { kind: KClaim, worker: w, task: t, lease: NO_ID, session: NO_ID }
    if (not(G_taskExists(t))) refuse(req, [], "no_such_task")
    else {
      // EXPIRE_ON_REQUEST (RA, RA'): the task's own dead lease is expired first, in the same transaction; without
      // it `dead` is empty and the claim is the code's at cd2e984
      val dead = deadOf(leases, now, t)
      val ts = U_sweepTasks(tasks, leases, dead)
      val ls = U_sweepLeases(leases, dead)
      val ss = U_sweepSessions(sessions, dead)
      val k = ts.get(t)
      val act = activeLease(ls, t)
      if (G_claimHolderBusy(k, ls, act, w))
        if (G_claimReplayExpired(ls, now, act)) commitO(ts, ls, ss, events, req, [], "lease_expired")
        else commitO(ts, ls, ss, events, req, [], "replay")
      else if (not(G_claimQueued(k))) commitR(ts, ls, ss, events, req, [], "not_queued", Set(k.status), Set())
      else if (not(admit)) commitO(ts, ls, ss, events, req, [], "worker_mismatch")
      else all {
        G_freshLeaseId(ls, id), // instance bound LEASE_IDS: no id left disables the insert
        commitO(
          U_claimTaskLeased(ts, t),
          U_claimInsertLease(ls, id, t, w, now, k.attempts + 1),
          ss,
          events,
          req,
          [],
          "leased",
        ),
      }
    }
  }

  // renew transaction (tasks.ts:137-150)
  action engine_renew(t: int, w: int, l: int): bool = {
    val req = { kind: KRenew, worker: w, task: t, lease: l, session: NO_ID }
    val h = holderCheck(leases, now, t, w, l)
    if (h != "ok") refuseHolder(req, [], h, l)
    else commitO(tasks, U_renewExpiry(leases, l, now), sessions, events, req, [], "renewed")
  }

  // openSession transaction (sessions.ts:22-63). `runnerOk`: the runner checks of sessions.ts:36-43 pass (the frame's
  // runner, the task's runner and the worker's advertised runners are the environment's).
  action engine_openSession(x: int, t: int, w: int, l: int, runnerOk: bool): bool = {
    val ex = sessions.get(x)
    val req = { kind: KOpen, worker: w, task: t, lease: l, session: x }
    val h = holderCheck(leases, now, t, w, l)
    if (G_openConflict(ex, t, w, l)) refuse(req, [], "conflict:session")
    // RA' on session_open (S6-U04 ticket T3): OPEN_RECORD 2 records on every lease_expired refusal, 1 only when the
    // session id is new (a replay of an existing session is refused without a write), 0 never
    else if (h != "ok") {
      if (OPEN_RECORD == 2 or (OPEN_RECORD == 1 and not(G_openReplay(ex)))) refuseHolder(req, [], h, l)
      else refuse(req, [], h)
    }
    else if (G_openReplay(ex)) refuse(req, [], "replay")
    else if (not(runnerOk)) refuse(req, [], "bad_request")
    else if (G_openLeaseTaken(sessions, l)) refuse(req, [], "conflict:lease")
    else commitO(U_openTaskRunning(tasks, t), leases, U_openInsert(sessions, x, t, w, l), events, req, [], "opened")
  }

  // ingestEvents transaction (sessions.ts:80-136). `batch` lists the items' event ids in batch order; the items whose
  // ids are in `results` are of type result, all with payload status `pay` (one result item can be taken).
  action engine_ingest(x: int, w: int, l: int, batch: List[int], results: Set[int], pay: Payload): bool = {
    val s = sessions.get(x)
    val todo = takeItems(events, x, batch, results, pay)
    val req = { kind: KIngest, worker: w, task: NO_ID, lease: l, session: x }
    if (not(G_ingestSessionExists(s))) refuse(req, batch, "no_such_session")
    else if (not(G_ingestOwner(s, w, l))) refuse(req, batch, "stale_lease:owner")
    else if (G_ingestForeignId(events, x, batch)) refuse(req, batch, "bad_frame")
    else if (not(G_ingestFresh(todo))) refuse(req, batch, "ack_replay")
    else {
      val h = holderCheck(leases, now, s.taskId, w, l)
      val term = hasResult(todo)
      val done = pay == PCompleted
      if (h != "ok") refuseHolder(req, batch, h, l)
      else if (not(G_ingestRunning(s))) refuse(req, batch, "stale_lease:status")
      else if (G_ingestBadTerminal(term, pay)) refuse(req, batch, "bad_terminal")
      else if (term)
        commitO(
          U_settleTask(tasks, s.taskId, done),
          U_settleLease(leases, l, done),
          sessions.set(x, U_settleSession(s, pay)),
          U_ingestEvents(events, todo),
          req,
          batch,
          "settled",
        )
      else commitO(tasks, leases, sessions, U_ingestEvents(events, todo), req, batch, "stored")
    }
  }

  // cancel transaction (tasks.ts:153-175)
  action engine_cancel(t: int): bool = {
    val req = { kind: KCancel, worker: NO_ID, task: t, lease: NO_ID, session: NO_ID }
    if (not(G_taskExists(t))) refuse(req, [], "no_such_task")
    else {
      // EXPIRE_ON_REQUEST: the task's own dead lease is expired first (RA); in RA' a refusal keeps that write (every
      // path that sees expiresAt <= now records the expiry)
      val dead = deadOf(leases, now, t)
      val ts = U_sweepTasks(tasks, leases, dead)
      val ls = U_sweepLeases(leases, dead)
      val ss = U_sweepSessions(sessions, dead)
      val k = ts.get(t)
      val act = activeLease(ls, t)
      if (G_cancelReplay(k)) commitO(ts, ls, ss, events, req, [], "replay")
      else if (G_cancelBadState(k)) commitR(ts, ls, ss, events, req, [], "bad_state", Set(k.status), Set())
      else commitO(
        U_cancelTask(ts, t),
        U_cancelLease(ls, act),
        U_cancelSessions(ss, act),
        events,
        req,
        [],
        if (act != NO_ID) "cancelled:lease" else "cancelled:nolease",
      )
    }
  }

  // admin read task.get (server.ts:392-405): the task row and the session of its lease. At cd2e984 it writes nothing;
  // with EXPIRE_ON_REQUEST it runs the expiry check (every dead lease) first, as RA's server.ts expire(), and that
  // check runs before the task is looked up, so a read of an unknown task id records the dead leases too (S4-U09:
  // patched server.ts:391-394 calls expire() and only then getTask; S2-U17's model refused an unknown id unwritten)
  action engine_read(t: int): bool = {
    val req = { kind: KRead, worker: NO_ID, task: t, lease: NO_ID, session: NO_ID }
    val dead = if (EXPIRE_ON_REQUEST) G_sweepDead(leases, now) else Set()
    val ts = U_sweepTasks(tasks, leases, dead)
    val ls = U_sweepLeases(leases, dead)
    val ss = U_sweepSessions(sessions, dead)
    if (not(G_taskExists(t))) commitO(ts, ls, ss, events, req, [], "no_such_task")
    else {
      val act = activeLease(leases, t)
      val rs = SESSION_IDS.filter(y => act != NO_ID and ss.get(y).opened and ss.get(y).leaseId == act).map(y => ss.get(y).status)
      commitR(ts, ls, ss, events, req, [], "read", Set(ts.get(t).status), rs)
    }
  }

  // sweep transaction (tasks.ts:182-205): one transaction for every dead lease
  action engine_sweep: bool = {
    val dead = G_sweepDead(leases, now)
    val req = { kind: KSweep, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID }
    commitO(
      U_sweepTasks(tasks, leases, dead),
      U_sweepLeases(leases, dead),
      U_sweepSessions(sessions, dead),
      events,
      req,
      [],
      if (dead == Set()) "none" else "expired",
    )
  }

  // ---- environment stimuli; each carries the engine response its handler dispatches synchronously
  // worker `claim` frame (server.ts:314-315)
  action env_claim(t: int, w: int, admit: bool, id: int): bool = engine_claim(t, w, admit, id)
  // worker `lease_renew` frame (server.ts:321-322)
  action env_renew(t: int, w: int, l: int): bool = engine_renew(t, w, l)
  // worker `session_open` frame (server.ts:325-334)
  action env_sessionOpen(x: int, t: int, w: int, l: int, runnerOk: bool): bool = engine_openSession(x, t, w, l, runnerOk)
  // worker `session_events` frame (server.ts:337-338)
  action env_sessionEvents(x: int, w: int, l: int, batch: List[int], results: Set[int], pay: Payload): bool =
    engine_ingest(x, w, l, batch, results, pay)
  // admin `task.cancel` (server.ts:421-423)
  action env_adminCancel(t: int): bool = engine_cancel(t)
  // admin `task.get` (server.ts:392)
  action env_read(t: int): bool = engine_read(t)
  // the sweeper timer fires (setInterval, server.ts:531; tick, server.ts:218-220)
  action env_sweepTick: bool = engine_sweep
  // the control plane's clock steps to any value, back or forward (Date.now, types.ts:31; SWITCHES clock_steps). No
  // code runs at a clock step: nothing is recorded.
  action env_clock(c: int): bool = all {
    tasks' = tasks,
    leases' = leases,
    sessions' = sessions,
    events' = events,
    now' = c,
    prevTasks' = tasks,
    prevLeases' = leases,
    prevSessions' = sessions,
    prevEvents' = events,
    prevNow' = now,
    lastReq' = { kind: KClock, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID },
    lastBatch' = [],
    outcome' = if (c < now) "back" else if (c > now) "forward" else "same",
    replyTask' = Set(),
    replySess' = Set(),
    shownExp' = shownExp,
    prevShownExp' = shownExp,
    shownFail' = shownFail,
    prevShownFail' = shownFail,
  }
  // the legitimate idle step: nothing arrives, nothing changes
  action idle: bool =
    refuse({ kind: KIdle, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID }, [], "idle")

  action step = {
    nondet t = TASKS.union(Set(UNKNOWN_TASK)).oneOf()
    nondet w = WORKERS.oneOf()
    nondet l = LEASE_IDS.oneOf()
    nondet x = SESSION_IDS.oneOf()
    nondet id = LEASE_IDS.oneOf()
    // a frame's batch: any nonempty list of event ids (repeats allowed), at most as long as EVENT_IDS is large
    nondet batch = EVENT_IDS.allListsUpTo(EVENT_IDS.size()).filter(b => b != []).oneOf()
    nondet results = EVENT_IDS.powerset().oneOf()
    nondet pay = PAYLOADS.oneOf()
    nondet c = 0.to(MAX_TIME).oneOf()
    nondet admit = Bool.oneOf()
    nondet runnerOk = Bool.oneOf()
    any {
      env_claim(t, w, admit, id),
      env_renew(t, w, l),
      env_sessionOpen(x, t, w, l, runnerOk),
      env_sessionEvents(x, w, l, batch, results, pay),
      env_adminCancel(t),
      env_read(t),
      env_sweepTick,
      env_clock(c),
      idle,
    }
  }

  // ---------------------------------------------------------------- branch observations (input-enabled rule)
  // one per code branch of each stimulus; each is run as its own witness (RESULTS.tsv)
  val ob_claim_noSuchTask: bool = lastReq.kind == KClaim and outcome == "no_such_task"
  val ob_claim_leaseExpired: bool = lastReq.kind == KClaim and outcome == "lease_expired"
  val ob_claim_replay: bool = lastReq.kind == KClaim and outcome == "replay"
  val ob_claim_notQueued: bool = lastReq.kind == KClaim and outcome == "not_queued"
  val ob_claim_workerMismatch: bool = lastReq.kind == KClaim and outcome == "worker_mismatch"
  val ob_claim_leased: bool = lastReq.kind == KClaim and outcome == "leased"
  val ob_renew_noSuchTask: bool = lastReq.kind == KRenew and outcome == "no_such_task"
  val ob_renew_staleForeign: bool = lastReq.kind == KRenew and outcome == "stale_lease:foreign"
  val ob_renew_staleReleased: bool = lastReq.kind == KRenew and outcome == "stale_lease:released"
  val ob_renew_leaseExpired: bool = lastReq.kind == KRenew and outcome == "lease_expired"
  val ob_renew_renewed: bool = lastReq.kind == KRenew and outcome == "renewed"
  val ob_open_conflictSession: bool = lastReq.kind == KOpen and outcome == "conflict:session"
  val ob_open_noSuchTask: bool = lastReq.kind == KOpen and outcome == "no_such_task"
  val ob_open_staleForeign: bool = lastReq.kind == KOpen and outcome == "stale_lease:foreign"
  val ob_open_staleReleased: bool = lastReq.kind == KOpen and outcome == "stale_lease:released"
  val ob_open_leaseExpired: bool = lastReq.kind == KOpen and outcome == "lease_expired"
  val ob_open_replay: bool = lastReq.kind == KOpen and outcome == "replay"
  val ob_open_badRequest: bool = lastReq.kind == KOpen and outcome == "bad_request"
  val ob_open_conflictLease: bool = lastReq.kind == KOpen and outcome == "conflict:lease"
  val ob_open_opened: bool = lastReq.kind == KOpen and outcome == "opened"
  val ob_events_noSuchSession: bool = lastReq.kind == KIngest and outcome == "no_such_session"
  val ob_events_staleOwner: bool = lastReq.kind == KIngest and outcome == "stale_lease:owner"
  val ob_events_ackReplay: bool = lastReq.kind == KIngest and outcome == "ack_replay"
  val ob_events_noSuchTask: bool = lastReq.kind == KIngest and outcome == "no_such_task"
  val ob_events_staleForeign: bool = lastReq.kind == KIngest and outcome == "stale_lease:foreign"
  val ob_events_staleReleased: bool = lastReq.kind == KIngest and outcome == "stale_lease:released"
  val ob_events_leaseExpired: bool = lastReq.kind == KIngest and outcome == "lease_expired"
  val ob_events_notRunning: bool = lastReq.kind == KIngest and outcome == "stale_lease:status"
  val ob_events_badTerminal: bool = lastReq.kind == KIngest and outcome == "bad_terminal"
  val ob_events_badFrame: bool = lastReq.kind == KIngest and outcome == "bad_frame"
  val ob_events_stored: bool = lastReq.kind == KIngest and outcome == "stored"
  val ob_events_settled: bool = lastReq.kind == KIngest and outcome == "settled"
  val ob_cancel_noSuchTask: bool = lastReq.kind == KCancel and outcome == "no_such_task"
  val ob_cancel_replay: bool = lastReq.kind == KCancel and outcome == "replay"
  val ob_cancel_badState: bool = lastReq.kind == KCancel and outcome == "bad_state"
  val ob_cancel_withLease: bool = lastReq.kind == KCancel and outcome == "cancelled:lease"
  val ob_cancel_noLease: bool = lastReq.kind == KCancel and outcome == "cancelled:nolease"
  val ob_sweep_expired: bool = lastReq.kind == KSweep and outcome == "expired"
  val ob_sweep_none: bool = lastReq.kind == KSweep and outcome == "none"
  val ob_clock_back: bool = lastReq.kind == KClock and outcome == "back"
  val ob_clock_forward: bool = lastReq.kind == KClock and outcome == "forward"
  val ob_idle: bool = lastReq.kind == KIdle and outcome == "idle"
}
