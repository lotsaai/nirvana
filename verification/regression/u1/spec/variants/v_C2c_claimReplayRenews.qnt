// HAZARD v_C2c_claimReplayRenews: a claim replay extends the lease's expiresAt instead of writing nothing (S8-U01: rebuilt on the re-frozen model d30f32d0)
// -*- mode: Bluespec; -*-
/**
 * U1 design model: nirvanad lease, session and result settlement (subsystems task-lease and session-log over
 * control.db) at source revision cd2e984.
 *
 * Written at S2 (code-first route) from the approved clauses C1-C8 of s2/CLAUSES.tsv (C2, C6, C7, C8 as rewritten
 * after the owner's rulings in s2/APPROVAL.md, s2/RULINGS-2026-12-17T2133Z.md and s2/RULINGS-2026-12-17T2300Z.md) and the settled census s0/census/cp (MATRIX, EDGES, CONSUMERS,
 * ASSUMPTIONS). S3 anchors every action to source lines; the anchors given here are the census rows the action
 * stands for.
 *
 * Design intent, not code (owner ruling 2026-12-17, Q3 settled): a lease ends at its expiresAt by the clock, and the
 * periodic expiry check (`sweep`) only records it. So this model differs from cd2e984 in four places, each an
 * expected S6 finding (NOTES.md): `claim` also takes a task whose unreleased lease is past its expiresAt (the code
 * claims only stored `queued`, tasks.ts:99), recording that lease's expiry in the same transaction; `cancel`
 * refuses a task that already counts as failed; the statuses reported for tasks and sessions
 * (`reportTask`, `reportSession`) apply expiry by the clock (the code reports the stored status,
 * tasks.ts:53-73); and (C8 as reworded after RULINGS-2026-12-17T2300Z: a failed task stays failed whatever the clock
 * does) a backward clock step records the expiry of every last-attempt lease the reading before it had passed, so
 * the task stays failed (the code has no such record; `tick`).
 *
 * S2-U17 re-freeze (owner rulings 2026-12-19T03:43Z C7, 2026-12-19T05:04Z assumes, 2026-12-19T07:53Z C2/T3, and
 * S6-U04 ticket T4; SPEC-CHANGES.md): C7, C7c and C8 are judged on what replies and reads showed, so the model
 * carries what a reply shows: `outcome` (the reply reason), `replyTask`/`replySess` (the statuses a reply carries)
 * and the history ghosts `shownExp`/`shownFail` with their pre-step copies; an admin read (`read`, task.get) is a
 * step. A reply that shows an expiry records it in its own transaction (C7c, "a lease_expired reply and an
 * unrecorded expiry cannot both be true"): the holder guard's lease_expired refusal of renew, session_open and
 * session_events, a claim refused not_queued, a cancel refused bad_state and a read record the expiry of the task's
 * lease past its expiresAt, as the expiry check would. The approved assumes (constant sanity only) are in props.qnt,
 * the main module, whose assumptions Veil's proofs take as premises.
 *
 * Atomicity: one action is one SQLite BEGIN IMMEDIATE transaction (C-M146..C-M152, C-S001 holds): claim, renew,
 * openSession, ingestEvents, cancel, sweep, read. The clock is read inside the transaction (C-P026), so `now` is
 * constant within an action. The clock itself moves only in `tick`, to any value in 0..MAX_TIME, back or forward
 * (owner ruling: wall-clock steps are an environment freedom). Worker frames carry any worker, task, lease, session
 * and batch of the instance, so lost, duplicated, reordered and stale frames are all covered. Workers, frames, admin
 * cancel and read, the sweep timer and the clock have no fairness.
 *
 * Abstractions (see SWITCHES.tsv and NOTES.md): createTask (every task exists queued at start); worker presence,
 * tags, runners and capacity checks of claim and openSession (left out: a refusal changes nothing, so leaving them
 * out only adds behaviour); the `waiting` statuses (no writer in packages/nirvanad); timestamps other than
 * expiresAt; event ts and payload contents other than the result status; the database's unique indexes are NOT
 * enforced as a rollback (a state they would refuse is visible to the properties instead).
 *
 * Ghost state for step properties: `prevTasks`, `prevLeases`, `prevSessions`, `prevEvents` and `prevNow` are the
 * pre-state of the last step; `lastReq` is the request (frame, admin call, timer or clock step) that the last step
 * handled and `lastSeqs` the seqs of its event batch (empty for any other request). They are separate variables,
 * not one record, so that Apalache can generate them in the one-step induction.
 */
module model {
  // ---------------------------------------------------------------- constants (instance modules fix them)
  const TASKS: Set[int]        // task ids; NO_ID (0) is never one of them
  const WORKERS: Set[int]      // worker ids from the authenticated connection (server.ts:308, C-M129); never NO_ID
  const SESSION_IDS: Set[int]  // session ids a worker may choose (sessions.ts:22-26); never NO_ID
  const LEASE_IDS: Set[int]    // lease ids newId() may return (tasks.ts:116); never NO_ID
  const MAX_SEQ: int           // largest event seq a frame carries
  const TTL: int               // lease ttlMs (tasks.ts:117,146), positive (C-P016)
  const MAX_TIME: int          // the clock takes values 0..MAX_TIME
  const MAX_ATTEMPTS: int      // the sweep's maxAttempts (tasks.ts:183, default 3)

  // ---------------------------------------------------------------- types
  type TaskStatus = TQueued | TLeased | TRunning | TDone | TFailed | TCancelled
  type ReleaseReason = RNull | RCompleted | RFailed | RCancelled | RExpired
  type SessionStatus = SRunning | SCompleted | SFailed | SAborted | SInterrupted
  // status field of an event payload: PNone for an item that is not a result, PBad for a result payload whose
  // status is not completed, failed or aborted (sessions.ts:11-15)
  type Payload = PNone | PCompleted | PFailed | PAborted | PBad
  type ReqKind = KInit | KClaim | KRenew | KOpen | KIngest | KCancel | KSweep | KClock | KIdle | KRead

  // tasks row (status, attempts)
  type Task = { status: TaskStatus, attempts: int }
  // leases row; `created` false = no row with this id; `released` = releasedAt is not null; `attempt` = the value
  // tasks.attempts takes in the claim transaction that inserts this lease (tasks.ts:118-131)
  type Lease = {
    created: bool, taskId: int, workerId: int, expiresAt: int, released: bool, releaseReason: ReleaseReason,
    attempt: int,
  }
  // sessions row; `opened` false = no row with this id; `result` = the result item's payload status (sessions.result)
  type Session = {
    opened: bool, taskId: int, leaseId: int, workerId: int, status: SessionStatus, lastEventSeq: int,
    result: Payload,
  }
  // events row (session_id, seq, type, payload status); the row id is abstracted
  type Event = { sessionId: int, seq: int, isResult: bool, payload: Payload }
  // the request the last step handled: frame kind, the authenticated worker, and the task, lease and session the
  // frame names (NO_ID where the request names none)
  type Req = { kind: ReqKind, worker: int, task: int, lease: int, session: int }

  // ---------------------------------------------------------------- state
  var tasks: int -> Task          // control.db tasks (status, attempts)
  var leases: int -> Lease        // control.db leases
  var sessions: int -> Session    // control.db sessions
  var events: Set[Event]          // control.db events
  var now: int                    // the control plane's clock (Date.now, types.ts:31)
  var prevTasks: int -> Task      // ghost: tasks before the last step
  var prevLeases: int -> Lease    // ghost: leases before the last step
  var prevSessions: int -> Session // ghost: sessions before the last step
  var prevEvents: Set[Event]      // ghost: events before the last step
  var prevNow: int                // ghost: the clock before (and during) the last step
  var lastReq: Req                // ghost: request handled by the last step
  var lastSeqs: Set[int]          // ghost: seqs of the event batch the last step handled
  // S2-U17 (S6-U04 ticket T4): what the last reply showed, and what replies have shown so far
  var outcome: str                // the reply reason of the last request (a Fail reason or the success branch)
  var replyTask: Set[TaskStatus]  // the task status the last reply carried (empty: none)
  var replySess: Set[SessionStatus] // the session status(es) the last reply carried (empty: none)
  var shownExp: Set[int]          // ghost: leases some reply or read has shown ended, ever
  var prevShownExp: Set[int]      // ghost: shownExp before the last step
  var shownFail: Set[int]         // ghost: tasks some reply or read has shown failed, ever
  var prevShownFail: Set[int]     // ghost: shownFail before the last step

  // ---------------------------------------------------------------- functional layer
  pure val NO_ID = 0
  pure val BIG = 1000000 // larger than every id of an instance
  pure val NO_LEASE: Lease = {
    created: false, taskId: NO_ID, workerId: NO_ID, expiresAt: 0, released: false, releaseReason: RNull, attempt: 0,
  }
  pure val NO_SESSION: Session = {
    opened: false, taskId: NO_ID, leaseId: NO_ID, workerId: NO_ID, status: SRunning, lastEventSeq: 0, result: PNone,
  }
  pure val PAYLOADS = Set(PCompleted, PFailed, PAborted, PBad)

  pure def maxInt(a: int, b: int): int = if (a > b) a else b
  pure def minOf(s: Set[int], dflt: int): int = s.fold(dflt, (a, b) => if (b < a) b else a)

  // the task's unreleased leases (C-M020: and(eq(leases.taskId), isNull(leases.releasedAt)))
  pure def activeLeases(ls: int -> Lease, t: int): Set[int] =
    LEASE_IDS.filter(i => ls.get(i).created and not(ls.get(i).released) and ls.get(i).taskId == t)
  // `.get()` returns one row; the model takes the smallest id (the order is not specified by the code)
  pure def activeLease(ls: int -> Lease, t: int): int = {
    val a = activeLeases(ls, t)
    if (a == Set()) NO_ID else minOf(a, BIG)
  }

  // the holder guard (holder.ts:13-28, C-M019, C-M036, C-M041): task exists; lease exists, of this task and worker,
  // unreleased and expiresAt > now
  pure def holder(ts: int -> Task, ls: int -> Lease, clock: int, t: int, w: int, l: int): bool = and {
    TASKS.contains(t),
    LEASE_IDS.contains(l),
    ls.get(l).created,
    ls.get(l).taskId == t,
    ls.get(l).workerId == w,
    not(ls.get(l).released),
    ls.get(l).expiresAt > clock,
  }
  // the holder guard's lease_expired refusal (holder.ts:26): all of `holder` but the lease is past its expiresAt
  pure def expiredHolder(ts: int -> Task, ls: int -> Lease, clock: int, t: int, w: int, l: int): bool = and {
    TASKS.contains(t),
    LEASE_IDS.contains(l),
    ls.get(l).created,
    ls.get(l).taskId == t,
    ls.get(l).workerId == w,
    not(ls.get(l).released),
    ls.get(l).expiresAt <= clock,
  }
  // the holder guard's reply reason (holder.ts:13-28): "ok" or the Fail reason
  pure def holderCheck(ls: int -> Lease, clock: int, t: int, w: int, l: int): str =
    if (not(TASKS.contains(t))) "no_such_task"
    else if (not(LEASE_IDS.contains(l) and ls.get(l).created and ls.get(l).taskId == t and ls.get(l).workerId == w))
      "stale_lease:foreign"
    else if (ls.get(l).released) "stale_lease:released"
    else if (ls.get(l).expiresAt <= clock) "lease_expired"
    else "ok"

  pure def sessionStatusOf(p: Payload): SessionStatus =
    if (p == PCompleted) SCompleted else if (p == PFailed) SFailed else SAborted

  // ingestEvents' contiguous prefix (sessions.ts:87-95): seqs cur+1..k are all in the batch and none before k is a
  // result item (the batch is cut after the first result)
  pure def takenUpTo(cur: int, seqs: Set[int], results: Set[int], k: int): bool = and {
    k > cur,
    1.to(MAX_SEQ).forall(j => (j > cur and j <= k) implies seqs.contains(j)),
    1.to(MAX_SEQ).forall(j => (j > cur and j < k) implies not(results.contains(j))),
  }
  // the last seq taken (the new lastEventSeq, sessions.ts:101-103); cur when nothing is taken
  pure def lastTaken(cur: int, seqs: Set[int], results: Set[int]): int =
    1.to(MAX_SEQ).filter(k => takenUpTo(cur, seqs, results, k)).fold(cur, (a, b) => maxInt(a, b))

  // the task status the control plane reports (getTask, listTasks, the dispatcher's offer and cancel's check): a
  // leased or running task whose unreleased lease is past its expiresAt counts as queued, or failed once its attempts
  // reached MAX_ATTEMPTS (design intent; cd2e984 reports the stored status, tasks.ts:53-73)
  pure def reportTask(ts: int -> Task, ls: int -> Lease, clock: int, t: int): TaskStatus = {
    val k = ts.get(t)
    val a = activeLease(ls, t)
    if ((k.status == TLeased or k.status == TRunning) and a != NO_ID and ls.get(a).expiresAt <= clock)
      if (k.attempts >= MAX_ATTEMPTS) TFailed else TQueued
    else k.status
  }
  // the session status the control plane reports: a running session whose unreleased lease is past its expiresAt
  // counts as interrupted (design intent; cd2e984 reports the stored status)
  pure def reportSession(ls: int -> Lease, ss: int -> Session, clock: int, x: int): SessionStatus = {
    val s = ss.get(x)
    if (s.opened and s.status == SRunning and LEASE_IDS.contains(s.leaseId) and not(ls.get(s.leaseId).released)
        and ls.get(s.leaseId).expiresAt <= clock) SInterrupted
    else s.status
  }

  // ---- recording an expiry, as the expiry check does (tasks.ts:187-200, C-M005, C-M014, C-M017, C-M045)
  // every unreleased lease with expiresAt <= clock
  pure def deadAt(ls: int -> Lease, clock: int): Set[int] =
    LEASE_IDS.filter(i => ls.get(i).created and not(ls.get(i).released) and ls.get(i).expiresAt <= clock)
  // the task's own such leases
  pure def deadOf(ls: int -> Lease, clock: int, t: int): Set[int] = deadAt(ls, clock).filter(i => ls.get(i).taskId == t)
  // the task of a recorded lease queued, or failed once attempts >= MAX_ATTEMPTS
  pure def expireTasks(ts: int -> Task, ls: int -> Lease, dead: Set[int]): int -> Task =
    TASKS.mapBy(t => {
      val k = ts.get(t)
      if (dead.exists(i => ls.get(i).taskId == t))
        { ...k, status: if (k.attempts >= MAX_ATTEMPTS) TFailed else TQueued }
      else k
    })
  // the lease released expired
  pure def expireLeases(ls: int -> Lease, dead: Set[int]): int -> Lease =
    LEASE_IDS.mapBy(i => if (dead.contains(i)) { ...ls.get(i), released: true, releaseReason: RExpired } else ls.get(i))
  // its running session interrupted
  pure def expireSessions(ss: int -> Session, dead: Set[int]): int -> Session =
    SESSION_IDS.mapBy(y => {
      val s = ss.get(y)
      if (s.opened and dead.contains(s.leaseId) and s.status == SRunning) { ...s, status: SInterrupted } else s
    })

  // ---- what a reply shows (S6-U04 ticket T4). A lease is shown ended by a lease_expired reply naming it (renew,
  // session_open, session_events), and by a claim, cancel or read of its task whose reply says the task is not leased
  // or running, or that issued a new lease (claim leased) or refused the holder lease_expired. A task is shown failed
  // by a reply carrying the status failed. props.qnt checks these against its own definition (inv_Obs).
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
  // one committed (or refused) transaction with its reply: the next table contents, the clock unchanged; `seqs` is
  // the event batch's seqs, `out` the reply reason, `rt` and `rs` the task and session statuses the reply carries
  action commitR(
    t2: int -> Task, l2: int -> Lease, s2: int -> Session, e2: Set[Event], req: Req, seqs: Set[int], out: str,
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
    lastSeqs' = seqs,
    outcome' = out,
    replyTask' = rt,
    replySess' = rs,
    shownExp' = shownExp.union(obsEnded(leases, req, out, rt)),
    prevShownExp' = shownExp,
    shownFail' = shownFail.union(obsFailed(req, rt)),
    prevShownFail' = shownFail,
  }
  // a request that writes nothing (a refusal or a replay)
  action refuse(req: Req, seqs: Set[int], out: str): bool =
    commitR(tasks, leases, sessions, events, req, seqs, out, Set(), Set())
  // a request whose transaction records the expiry of the leases `dead` (and writes nothing else)
  action recordR(dead: Set[int], req: Req, seqs: Set[int], out: str, rt: Set[TaskStatus], rs: Set[SessionStatus]): bool =
    commitR(expireTasks(tasks, leases, dead), expireLeases(leases, dead), expireSessions(sessions, dead), events, req,
      seqs, out, rt, rs)

  action init = all {
    tasks' = TASKS.mapBy(_ => { status: TQueued, attempts: 0 }),
    leases' = LEASE_IDS.mapBy(_ => NO_LEASE),
    sessions' = SESSION_IDS.mapBy(_ => NO_SESSION),
    events' = Set(),
    now' = 0,
    prevTasks' = TASKS.mapBy(_ => { status: TQueued, attempts: 0 }),
    prevLeases' = LEASE_IDS.mapBy(_ => NO_LEASE),
    prevSessions' = SESSION_IDS.mapBy(_ => NO_SESSION),
    prevEvents' = Set(),
    prevNow' = 0,
    lastReq' = { kind: KInit, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID },
    lastSeqs' = Set(),
    outcome' = "init",
    replyTask' = Set(),
    replySess' = Set(),
    shownExp' = Set(),
    prevShownExp' = Set(),
    shownFail' = Set(),
    prevShownFail' = Set(),
  }

  // worker `claim` frame (tasks.ts:80-134; C-M002, C-M013, C-M015, C-M034, C-M040). Replay while the worker holds
  // the task's active lease, not past its expiresAt, and the task is leased or running: no write (tasks.ts:94-98).
  // A queued task, or (design intent, C7) a leased or running task whose active lease is past its expiresAt and
  // whose attempts are below MAX_ATTEMPTS, is claimed: the expired lease (if any) is released expired and its running
  // session interrupted, as the expiry check would, then one new lease and the task leased, attempts + 1, all in one
  // transaction. The expired holder itself may claim again this way (owner ruling Q-B: a new attempt). Anything else
  // is refused not_queued with the status the control plane reports; a task's lease past its expiresAt (its last
  // attempt's) is recorded in that transaction (S2-U17: the reply shows it).
  action claim(t: int, w: int): bool = {
    val task = tasks.get(t)
    val act = activeLease(leases, t)
    val busy = task.status == TLeased or task.status == TRunning
    val live = act != NO_ID and leases.get(act).expiresAt > now
    val replay = live and leases.get(act).workerId == w and busy
    val takeover = busy and act != NO_ID and not(live) and task.attempts < MAX_ATTEMPTS
    val free = LEASE_IDS.filter(i => not(leases.get(i).created))
    val id = minOf(free, BIG)
    val req = { kind: KClaim, worker: w, task: t, lease: NO_ID, session: NO_ID }
    if (replay)
      commitR(tasks, leases.setBy(act, x => { ...x, expiresAt: maxInt(x.expiresAt, now + TTL) }), sessions, events, req, Set(), "replay", Set(), Set())
    else if (not(task.status == TQueued or takeover))
      recordR(deadOf(leases, now, t), req, Set(), "not_queued", Set(reportTask(tasks, leases, now, t)), Set())
    else all {
      free != Set(), // instance bound: no lease id left
      commitR(
        tasks.set(t, { status: TLeased, attempts: task.attempts + 1 }),
        LEASE_IDS.mapBy(i =>
          if (i == id) {
            created: true, taskId: t, workerId: w, expiresAt: now + TTL, released: false, releaseReason: RNull,
            attempt: task.attempts + 1,
          }
          else if (takeover and i == act) { ...leases.get(i), released: true, releaseReason: RExpired }
          else leases.get(i)),
        SESSION_IDS.mapBy(y => {
          val s = sessions.get(y)
          if (takeover and s.opened and s.leaseId == act and s.status == SRunning) { ...s, status: SInterrupted } else s
        }),
        events,
        { ...req, lease: id },
        Set(),
        "leased",
        Set(),
        Set(),
      ),
    }
  }

  // worker `lease_renew` frame (tasks.ts:137-150; C-M035): holder guard, then expiresAt = max(expiresAt, now + TTL);
  // the guard's lease_expired refusal records the expiry (C7c)
  action renew(t: int, w: int, l: int): bool = {
    val req = { kind: KRenew, worker: w, task: t, lease: l, session: NO_ID }
    if (holder(tasks, leases, now, t, w, l))
      commitR(tasks, leases.setBy(l, x => { ...x, expiresAt: maxInt(x.expiresAt, now + TTL) }), sessions, events, req,
        Set(), "renewed", Set(), Set())
    else if (expiredHolder(tasks, leases, now, t, w, l))
      recordR(Set(l), req, Set(), "lease_expired", Set(), Set())
    else
      refuse(req, Set(), holderCheck(leases, now, t, w, l))
  }

  // worker `session_open` frame (sessions.ts:22-63; C-M003, C-M043): conflict when the id exists for another task,
  // worker or lease; holder guard (its lease_expired refusal records the expiry, C7c); replay when it exists; conflict
  // when the lease already has a session; else insert the session running and move the task from leased to running
  action openSession(x: int, t: int, w: int, l: int): bool = {
    val ex = sessions.get(x)
    val conflict = ex.opened and (ex.leaseId != l or ex.workerId != w or ex.taskId != t)
    val leaseTaken = SESSION_IDS.exists(y => sessions.get(y).opened and sessions.get(y).leaseId == l)
    val req = { kind: KOpen, worker: w, task: t, lease: l, session: x }
    if (conflict)
      refuse(req, Set(), "conflict:session")
    else if (holder(tasks, leases, now, t, w, l)) {
      if (ex.opened)
        refuse(req, Set(), "replay")
      else if (leaseTaken)
        refuse(req, Set(), "conflict:lease")
      else
        commitR(
          tasks.setBy(t, k => if (k.status == TLeased) { ...k, status: TRunning } else k),
          leases,
          sessions.set(x, {
            opened: true, taskId: t, leaseId: l, workerId: w, status: SRunning, lastEventSeq: 0, result: PNone,
          }),
          events,
          req,
          Set(),
          "opened",
          Set(),
          Set(),
        )
    }
    else if (expiredHolder(tasks, leases, now, t, w, l))
      recordR(Set(l), req, Set(), "lease_expired", Set(), Set())
    else
      refuse(req, Set(), holderCheck(leases, now, t, w, l))
  }

  // worker `session_events` frame (sessions.ts:71-119; C-M006, C-M018, C-M046, C-M060, C-M065, C-M071). The batch
  // has one item per seq in `seqs`; the items in `results` are of type result, all with payload status `pay`.
  // Unknown session, or another worker or lease: refused. No seq above the cursor: pure replay, no write. Holder
  // guard (its lease_expired refusal records the expiry, C7c); the session must be running. The contiguous prefix
  // after the cursor, cut after the first result, is stored; an invalid terminal payload refuses the whole frame. A
  // stored result settles session, lease and task.
  action ingest(x: int, w: int, l: int, seqs: Set[int], results: Set[int], pay: Payload): bool = {
    val s = sessions.get(x)
    val cur = s.lastEventSeq
    val last = lastTaken(cur, seqs, results)
    val term = last > cur and results.contains(last)
    val rows = seqs.filter(k => k > cur and k <= last).map(k => {
      sessionId: x, seq: k, isResult: results.contains(k), payload: if (results.contains(k)) pay else PNone,
    })
    val done = pay == PCompleted
    val req = { kind: KIngest, worker: w, task: NO_ID, lease: l, session: x }
    if (not(s.opened))
      refuse(req, seqs, "no_such_session")
    else if (s.workerId != w or s.leaseId != l)
      refuse(req, seqs, "stale_lease:owner")
    else if (not(seqs.exists(k => k > cur)))
      refuse(req, seqs, "ack_replay")
    else if (holder(tasks, leases, now, s.taskId, w, l)) {
      if (s.status != SRunning)
        refuse(req, seqs, "stale_lease:status")
      else if (term and pay == PBad)
        refuse(req, seqs, "bad_terminal")
      else if (term)
        commitR(
          tasks.setBy(s.taskId, k => { ...k, status: if (done) TDone else TFailed }),
          leases.setBy(l, k => { ...k, released: true, releaseReason: if (done) RCompleted else RFailed }),
          sessions.set(x, { ...s, lastEventSeq: last, status: sessionStatusOf(pay), result: pay }),
          events.union(rows),
          req,
          seqs,
          "settled",
          Set(),
          Set(),
        )
      else
        commitR(tasks, leases, sessions.set(x, { ...s, lastEventSeq: last }), events.union(rows), req, seqs,
          if (last == cur) "gap" else "stored", Set(), Set())
    }
    else if (expiredHolder(tasks, leases, now, s.taskId, w, l))
      recordR(Set(l), req, seqs, "lease_expired", Set(), Set())
    else
      refuse(req, seqs, holderCheck(leases, now, s.taskId, w, l))
  }

  // admin `task.cancel` (tasks.ts:153-175; C-M004, C-M016, C-M044): cancelled is a replay, done or failed refused
  // bad_state with that status (design intent: judged on the reported status, so a task that counts as failed by
  // expiry is refused too, and that expiry is recorded in the refusal's transaction, S2-U17); else the active lease
  // (if any) is released cancelled, its running session aborted, and the task cancelled. S2-U17: the active lease is
  // found by membership in the task's unreleased leases (`own`), not by comparing `activeLease` with the NO_ID
  // sentinel, so a lease whose id is 0 is cancelled too (identical whenever no lease id is NO_ID; SPEC-CHANGES.md)
  action cancel(t: int): bool = {
    val task = tasks.get(t)
    val act = activeLease(leases, t)
    val own = activeLeases(leases, t)
    val st = reportTask(tasks, leases, now, t)
    val req = { kind: KCancel, worker: NO_ID, task: t, lease: act, session: NO_ID }
    if (st == TCancelled)
      refuse(req, Set(), "replay")
    else if (st == TDone or st == TFailed)
      recordR(deadOf(leases, now, t), req, Set(), "bad_state", Set(st), Set())
    else
      commitR(
        tasks.set(t, { ...task, status: TCancelled }),
        LEASE_IDS.mapBy(i =>
          if (own.contains(i)) { ...leases.get(i), released: true, releaseReason: RCancelled }
          else leases.get(i)),
        SESSION_IDS.mapBy(y => {
          val s = sessions.get(y)
          if (s.opened and own.contains(s.leaseId) and s.status == SRunning) { ...s, status: SAborted } else s
        }),
        events,
        req,
        Set(),
        if (own != Set()) "cancelled:lease" else "cancelled:nolease",
        Set(),
        Set(),
      )
  }

  // admin `task.get` (server.ts:392-405; S2-U17, S6-U04 ticket T4): replies the status the control plane reports for
  // the task and for the session of its active lease; a lease of the task past its expiresAt is recorded in the
  // read's transaction (the reply shows it ended)
  action read(t: int): bool = {
    val act = activeLease(leases, t)
    val req = { kind: KRead, worker: NO_ID, task: t, lease: NO_ID, session: NO_ID }
    recordR(deadOf(leases, now, t), req, Set(), "read", Set(reportTask(tasks, leases, now, t)),
      SESSION_IDS.filter(y => act != NO_ID and sessions.get(y).opened and sessions.get(y).leaseId == act)
        .map(y => reportSession(leases, sessions, now, y)))
  }

  // the sweeper tick (tasks.ts:182-205; C-M005, C-M014, C-M017, C-M045): every unreleased lease with
  // expiresAt <= now is released expired, its running session interrupted, its task queued, or failed once
  // attempts >= MAX_ATTEMPTS; one transaction for all of them
  action sweep: bool = {
    val dead = deadAt(leases, now)
    val req = { kind: KSweep, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID }
    recordR(dead, req, Set(), if (dead == Set()) "none" else "expired", Set(), Set())
  }

  // the control plane's clock steps to any value, back or forward (environment freedom; C-S015). Design intent (C8 as
  // reworded after RULINGS-2026-12-17T2300Z: a task that counted as failed stays failed whatever the clock does): the
  // clock never steps back past an unrecorded failure. A backward step records, as the expiry check would at the
  // reading before the step, every unreleased lease of a task at MAX_ATTEMPTS whose expiresAt that reading had
  // passed: the lease released expired, its running session interrupted, the task failed. An expired lease below the
  // maximum stays unrecorded (live again after the step, NOTES.md Q-C).
  action tick(c: int): bool = {
    val dead = if (c >= now) Set() else LEASE_IDS.filter(i => and {
      leases.get(i).created,
      not(leases.get(i).released),
      leases.get(i).expiresAt <= now,
      TASKS.contains(leases.get(i).taskId),
      tasks.get(leases.get(i).taskId).attempts >= MAX_ATTEMPTS,
    })
    all {
      tasks' = expireTasks(tasks, leases, dead),
      leases' = expireLeases(leases, dead),
      sessions' = expireSessions(sessions, dead),
      events' = events,
      now' = c,
      prevTasks' = tasks,
      prevLeases' = leases,
      prevSessions' = sessions,
      prevEvents' = events,
      prevNow' = now,
      lastReq' = { kind: KClock, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID },
      lastSeqs' = Set(),
      outcome' = if (c < now) "back" else if (c > now) "forward" else "same",
      replyTask' = Set(),
      replySess' = Set(),
      shownExp' = shownExp,
      prevShownExp' = shownExp,
      shownFail' = shownFail,
      prevShownFail' = shownFail,
    }
  }

  // the legitimate idle step: nothing arrives, nothing changes
  action idle: bool = refuse({ kind: KIdle, worker: NO_ID, task: NO_ID, lease: NO_ID, session: NO_ID }, Set(), "idle")

  action step = {
    nondet t = TASKS.oneOf()
    nondet w = WORKERS.oneOf()
    nondet l = LEASE_IDS.oneOf()
    nondet x = SESSION_IDS.oneOf()
    nondet seqs = 1.to(MAX_SEQ).powerset().exclude(Set(Set())).oneOf()
    nondet results = seqs.powerset().oneOf()
    nondet pay = PAYLOADS.oneOf()
    nondet c = 0.to(MAX_TIME).oneOf()
    any {
      claim(t, w),
      renew(t, w, l),
      openSession(x, t, w, l),
      ingest(x, w, l, seqs, results, pay),
      cancel(t),
      read(t),
      sweep,
      tick(c),
      idle,
    }
  }
}
