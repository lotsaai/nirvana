// -*- mode: Bluespec; -*-
/**
 * U1 properties: one property per approved clause C1-C8 (s2/CLAUSES.tsv), the witnesses (boolean vals used as
 * observations, one per `quint run --observation`) and legal edge observations.
 *
 * Reads only the observable state listed in OBSERVABLE.tsv: the variables tasks, leases, sessions, events, now,
 * prevTasks, prevLeases, prevSessions, prevEvents, prevNow, lastReq, lastBatch, outcome, replyTask, replySess,
 * shownExp, prevShownExp, shownFail, prevShownFail, the constants and the types of `model`, and the model's report
 * functions reportTask and reportSession (the statuses the control plane reports: system output, not a guard). It
 * defines its own predicates and never calls the model's guard functions, so a model variant cannot weaken a property.
 *
 * Step properties (C2, the step parts of C3 and C4, C7, C7c, C8) compare the pre-state prev* of the last step with
 * the current state, and read `lastReq` and `lastBatch`, the request the last step handled.
 *
 * Re-frozen at S2-U17 from S6-U04's rewording (owner rulings 2026-12-19T03:43Z C7, 2026-12-19T07:53Z C2/T3; S6-U04
 * ticket T4; SPEC-CHANGES.md): C7 and C8 are judged on what was observed: the clock a request read in its own
 * transaction, and what replies and reads have shown (`outcome`, the reply reason; `replyTask`/`replySess`, the
 * statuses a reply carried; `shownExp`/`shownFail`, what replies have shown so far, checked against this module's own
 * definition by inv_Obs). Conjuncts that judged the clock in a state no request read are dropped. C7 (b) requires
 * admission. New clause C7c: a lease_expired reply records the expiry in the same transaction. C2 keeps its meaning (a
 * pure replay changes nothing) and is judged on observable state (`u1ObsUnchanged`): what every reply and read
 * returns, so recording an expiry already past its deadline is not a change.
 *
 * R2-U01 (rollback ticket ROLLBACK-S8-S2-seq.md, design docs/design/v0.md `[D]` Ivan 2026-12-20): no integer
 * sequence number. Events carry ids compared with == only and are stored as a list in storage (arrival) order. C3 and
 * C5 are restated over ids and list positions with the same intent (SPEC-CHANGES.md; the part of the old C5 that
 * cannot be stated at this level is an owner question in QUESTIONS.md); the assume on MAX_SEQ goes with MAX_SEQ.
 */
module props {
  import model.* from "./model"
  export model.*

  // approved assumes (owner ruling 2026-12-19T05:04Z): constant sanity only, no claim about nirvanad's behaviour.
  // They are here, in the main module, because Veil's proofs take only the main module's assumptions as premises.
  assume leaseIdsBelowBig = LEASE_IDS.forall(i => i != NO_ID and i < BIG)
  assume maxAttemptsPos = MAX_ATTEMPTS >= 1

  // ---------------------------------------------------------------- helpers (property-side, independent of the model)
  pure val TERMINAL_SESSION = Set(SCompleted, SFailed, SAborted)

  pure def isUnreleased(l: Lease): bool = l.created and not(l.released)
  // ids of the task's leases whose releasedAt is null
  pure def unreleasedOf(ls: int -> Lease, t: int): Set[int] =
    LEASE_IDS.filter(i => isUnreleased(ls.get(i)) and ls.get(i).taskId == t)
  // a session's stored items, in storage order; its items of type result; its other items
  pure def rowsOf(evs: List[Event], x: int): List[Event] = evs.select(e => e.sessionId == x)
  pure def resultRowsOf(evs: List[Event], x: int): List[Event] = evs.select(e => e.sessionId == x and e.isResult)
  pure def otherRowsOf(evs: List[Event], x: int): List[Event] = evs.select(e => e.sessionId == x and not(e.isResult))
  // an item with event id `i` is stored in `evs` (ids compared with == only)
  pure def storedIn(evs: List[Event], i: int): bool = evs.select(e => e.id == i) != []
  // the ids of `l`, in order
  pure def idsOf(l: List[Event]): List[int] = l.foldl([], (acc, e) => acc.append(e.id))
  // the ids of `batch` that `evs` does not hold, in batch order, each once (design v0.md section 5: "skips ids it
  // already has and keeps arrival order")
  pure def unstoredIds(evs: List[Event], batch: List[int]): List[int] =
    batch.foldl([], (acc, i) => if (storedIn(evs, i) or acc.select(j => j == i) != []) acc else acc.append(i))
  // `a` is a prefix of `b` (slice is only taken where it is defined)
  pure def idsPrefix(a: List[int], b: List[int]): bool = if (a.length() <= b.length()) b.slice(0, a.length()) == a else false
  pure def eventsPrefix(a: List[Event], b: List[Event]): bool =
    if (a.length() <= b.length()) b.slice(0, a.length()) == a else false
  // the items of `b` after its prefix of the length of `a`
  pure def eventsAfter(a: List[Event], b: List[Event]): List[Event] =
    if (a.length() <= b.length()) b.slice(a.length(), b.length()) else []
  pure def leaseAt(ls: int -> Lease, i: int): Lease =
    if (LEASE_IDS.contains(i)) ls.get(i)
    else { created: false, taskId: 0, workerId: 0, expiresAt: 0, released: false, releaseReason: RNull, attempt: 0 }
  pure def sessionAt(ss: int -> Session, x: int): Session =
    if (SESSION_IDS.contains(x)) ss.get(x)
    else { opened: false, taskId: 0, leaseId: 0, workerId: 0, status: SRunning, result: PNone }
  pure def taskAt(ts: int -> Task, t: int): Task =
    if (TASKS.contains(t)) ts.get(t) else { status: TCancelled, attempts: 0 }

  // C2: in a state with leases `ls` and clock `clock`, lease `l` is an unreleased lease of task `t`, held by worker `w`, and not past its expiresAt by
  // that clock
  pure def heldAt(ls: int -> Lease, clock: int, t: int, w: int, l: int): bool = and {
    unreleasedOf(ls, t).contains(l),
    leaseAt(ls, l).workerId == w,
    clock < leaseAt(ls, l).expiresAt,
  }

  val u1Unchanged: bool = and {
    tasks == prevTasks,
    leases == prevLeases,
    sessions == prevSessions,
    events == prevEvents,
  }

  // C2 judged on observable state (owner ruling 2026-12-19T07:53Z): what every reply and read returns, by the clock
  // of its state. An unreleased lease past its expiresAt is expired from its deadline on (C7): it reads as released by
  // expiry, a leased or running task holding one reads as queued (failed at MAX_ATTEMPTS, C6, C7 (c)), and a running
  // session on it reads as interrupted (C7 (d)). Everything else reads as its row. These are this module's own
  // definitions (C6, C7), not the model's report functions.
  pure def leaseView(l: Lease, clock: int): Lease =
    if (l.created and not(l.released) and l.expiresAt <= clock) { ...l, released: true, releaseReason: RExpired } else l
  pure def taskView(ts: int -> Task, ls: int -> Lease, clock: int, t: int): Task = {
    val k = ts.get(t)
    if (Set(TLeased, TRunning).contains(k.status) and unreleasedOf(ls, t).exists(i => ls.get(i).expiresAt <= clock))
      { ...k, status: if (k.attempts >= MAX_ATTEMPTS) TFailed else TQueued }
    else k
  }
  pure def sessionView(ls: int -> Lease, ss: int -> Session, clock: int, x: int): Session = {
    val s = ss.get(x)
    val l = leaseAt(ls, s.leaseId)
    if (s.opened and s.status == SRunning and l.created and not(l.released) and l.expiresAt <= clock)
      { ...s, status: SInterrupted }
    else s
  }
  // nothing any reply or read returns changed at the last step: every task, lease and session reads the same, each by
  // the clock of its own state, and no event was stored
  val u1ObsUnchanged: bool = and {
    TASKS.forall(t => taskView(tasks, leases, now, t) == taskView(prevTasks, prevLeases, prevNow, t)),
    LEASE_IDS.forall(i => leaseView(leases.get(i), now) == leaseView(prevLeases.get(i), prevNow)),
    SESSION_IDS.forall(x => sessionView(leases, sessions, now, x) == sessionView(prevLeases, prevSessions, prevNow, x)),
    events == prevEvents,
  }

  // a pure replay: a claim while the worker already holds the task's unreleased lease, not past its expiresAt (an
  // expired lease is ended, C7), and the task is leased or running (tasks.ts:94-98); a session_open naming an existing
  // session with its own task, worker and lease (sessions.ts:35); a session_events frame naming an existing session
  // whose every event id is already stored (design v0.md section 5: an id already stored is skipped; R2-U01, was: every
  // seq at or below the session's lastEventSeq). A repeated renew is not a pure replay (coordinator default, Q2).
  val pureReplay: bool = or {
    and {
      lastReq.kind == KClaim,
      unreleasedOf(prevLeases, lastReq.task)
        .exists(i => leaseAt(prevLeases, i).workerId == lastReq.worker and prevNow < leaseAt(prevLeases, i).expiresAt),
      Set(TLeased, TRunning).contains(taskAt(prevTasks, lastReq.task).status),
    },
    and {
      lastReq.kind == KOpen,
      sessionAt(prevSessions, lastReq.session).opened,
      sessionAt(prevSessions, lastReq.session).taskId == lastReq.task,
      sessionAt(prevSessions, lastReq.session).workerId == lastReq.worker,
      sessionAt(prevSessions, lastReq.session).leaseId == lastReq.lease,
    },
    and {
      lastReq.kind == KIngest,
      sessionAt(prevSessions, lastReq.session).opened,
      lastBatch.select(i => not(storedIn(prevEvents, i))) == [],
    },
  }

  // ---------------------------------------------------------------- properties, one per clause

  /// C1: at every moment each task has at most one lease whose releasedAt is null.
  val inv_C1: bool = TASKS.forall(t => unreleasedOf(leases, t).size() <= 1)

  /// C2: a lease's expiresAt changes, a session is opened, or events are stored for a session only when, at that
  /// step, the lease the worker names is the task's unreleased lease, held by that worker, and not past its
  /// expiresAt by the control plane's clock, and, for a session, is the lease that session was opened with; a pure
  /// replay changes nothing (judged on observable state, ruling 2026-12-19T07:53Z: what every reply and read returns).
  val inv_C2: bool = and {
    LEASE_IDS.forall(i =>
      (prevLeases.get(i).created and leases.get(i).expiresAt != prevLeases.get(i).expiresAt) implies and {
        lastReq.lease == i,
        heldAt(prevLeases, prevNow, prevLeases.get(i).taskId, lastReq.worker, i),
      }),
    SESSION_IDS.forall(x =>
      (sessions.get(x).opened and not(prevSessions.get(x).opened)) implies and {
        heldAt(prevLeases, prevNow, sessions.get(x).taskId, lastReq.worker, lastReq.lease),
        sessions.get(x).leaseId == lastReq.lease,
      }),
    SESSION_IDS.forall(x =>
      rowsOf(events, x) != rowsOf(prevEvents, x) implies and {
        heldAt(prevLeases, prevNow, prevSessions.get(x).taskId, lastReq.worker, lastReq.lease),
        prevSessions.get(x).leaseId == lastReq.lease,
      }),
    pureReplay implies u1ObsUnchanged,
  }

  /// C3 (restated over list positions, R2-U01): a session stores at most one item of type result; it is the session's
  /// last stored item, and no item is stored for the session after it.
  val inv_C3: bool = SESSION_IDS.forall(x => and {
    resultRowsOf(events, x).length() <= 1,
    rowsOf(events, x) == otherRowsOf(events, x).concat(resultRowsOf(events, x)),
    resultRowsOf(prevEvents, x) != [] implies rowsOf(events, x) == rowsOf(prevEvents, x),
  })

  // C4 helpers: the session's status is a terminal status, its lease is released with reason completed (for
  // completed) or failed (otherwise), and its task is done (for completed) or failed (otherwise)
  pure def settledIn(ts: int -> Task, ls: int -> Lease, ss: int -> Session, x: int): bool = {
    val s = ss.get(x)
    val l = leaseAt(ls, s.leaseId)
    val ok = s.status == SCompleted
    and {
      TERMINAL_SESSION.contains(s.status),
      l.created,
      l.released,
      l.releaseReason == (if (ok) RCompleted else RFailed),
      taskAt(ts, s.taskId).status == (if (ok) TDone else TFailed),
    }
  }
  pure def statusMatches(st: SessionStatus, p: Payload): bool = or {
    st == SCompleted and p == PCompleted,
    st == SFailed and p == PFailed,
    st == SAborted and p == PAborted,
  }

  /// C4: a session has a stored result item exactly when its status is the payload's terminal status, its lease is
  /// released with reason completed (for completed) or failed (otherwise), and its task is done (for completed) or
  /// failed (otherwise); the three change in the same step as the item is stored.
  val inv_C4: bool = SESSION_IDS.forall(x => sessions.get(x).opened implies and {
    (resultRowsOf(events, x) != []) == settledIn(tasks, leases, sessions, x),
    resultRowsOf(events, x).select(r => not(statusMatches(sessions.get(x).status, r.payload))) == [],
    (resultRowsOf(events, x) != [] and resultRowsOf(prevEvents, x) == []) implies and {
      not(TERMINAL_SESSION.contains(prevSessions.get(x).status)),
      not(leaseAt(prevLeases, sessions.get(x).leaseId).released),
      not(Set(TDone, TFailed).contains(taskAt(prevTasks, sessions.get(x).taskId).status)),
    },
  })

  /// C5 (restated over event ids, R2-U01): each event id is stored at most once, and stored events are kept in arrival
  /// order: no stored item moves or vanishes, and the items a step stores follow the items stored before it, in the
  /// order of the batch that carried them, each the batch's next id not stored yet, none skipped (a batch may be cut,
  /// C3, or refused whole). A session's stored events are those items of its own, in the same order.
  val inv_C5: bool = and {
    events.indices().forall(j => events.indices().forall(k => events[j].id == events[k].id implies j == k)),
    eventsPrefix(prevEvents, events),
    idsPrefix(idsOf(eventsAfter(prevEvents, events)), unstoredIds(prevEvents, lastBatch)),
  }

  // a lease past its expiresAt by `clock`: unreleased with expiresAt <= clock (C6, C7)
  pure def pastDue(l: Lease, clock: int): bool = isUnreleased(l) and l.expiresAt <= clock
  // the task's unreleased leases not past their expiresAt by `clock`
  pure def liveOf(ls: int -> Lease, clock: int, t: int): Set[int] =
    unreleasedOf(ls, t).filter(i => clock < ls.get(i).expiresAt)

  /// C6: a task counts as leased or running exactly when it has one lease that is not released and whose expiresAt
  /// has not passed by the control plane's clock; every other task has no such lease, whatever its stored status
  /// says. "Counts as" is the status the control plane reports (reportTask).
  val inv_C6: bool = TASKS.forall(t => {
    val n = liveOf(leases, now, t).size()
    val counted = Set(TLeased, TRunning).contains(reportTask(tasks, leases, now, t))
    and {
      counted == (n == 1),
      not(counted) implies n == 0,
    }
  })

  // ---- S6-U04: what a step's reply showed (independent of the model's obsEnded/obsFailed; inv_Obs compares)
  // leases shown ended: a lease_expired reply naming the lease; a claim, cancel or read of the task whose reply says
  // it is not leased or running, that issued a new lease, or that refused the holder lease_expired
  val obsEndedStep: Set[int] = {
    val named = if (and {
      Set(KRenew, KOpen, KIngest).contains(lastReq.kind),
      outcome == "lease_expired",
      LEASE_IDS.contains(lastReq.lease),
    }) Set(lastReq.lease) else Set()
    val showsTask = or {
      lastReq.kind == KClaim and (outcome == "lease_expired" or outcome == "leased"),
      replyTask != Set() and not(replyTask.contains(TLeased)) and not(replyTask.contains(TRunning)),
    }
    val ofTask = if (and {
      Set(KClaim, KCancel, KRead).contains(lastReq.kind),
      TASKS.contains(lastReq.task),
      showsTask,
    }) unreleasedOf(prevLeases, lastReq.task) else Set()
    named.union(ofTask)
  }
  // tasks shown failed: a reply carrying the task status failed
  val obsFailedStep: Set[int] =
    if (TASKS.contains(lastReq.task) and replyTask == Set(TFailed)) Set(lastReq.task) else Set()
  /// the model's history of what replies showed is exactly the union of each step's showing
  val inv_Obs: bool = and {
    shownExp == prevShownExp.union(obsEndedStep),
    shownFail == prevShownFail.union(obsFailedStep),
  }
  // lease `i` is ended for the request of the last step: past its expiresAt by the clock that request read, or
  // shown ended by an earlier reply or read
  def endedForReq(i: int): bool = pastDue(leaseAt(prevLeases, i), prevNow) or prevShownExp.contains(i)

  /// C7 (reworded on observations, S6-U04): once a lease's expiresAt has passed by the clock a request reads, or a
  /// reply or read has shown it ended, the control plane treats it as ended, whether or not the periodic expiry check
  /// has run: (a) the holder's renew and events are refused (no extension, nothing stored); (b) any worker the
  /// admission checks accept, the expired holder included, may claim the task as a new attempt, unless (c) it used
  /// its maximum number of attempts, when it counts as failed; (d) a read of the task and its session says so; (e) the
  /// expiry check only writes down what has already happened (a step of it changes no reported status). An expiry no
  /// request read and no reply showed is not judged (a backward clock step may undo it).
  val inv_C7: bool = and { inv_C7a, inv_C7b, inv_C7cd, inv_C7e }
  // (a)
  val inv_C7a: bool =
    (Set(KRenew, KIngest).contains(lastReq.kind) and endedForReq(lastReq.lease)) implies and {
      leaseAt(leases, lastReq.lease).expiresAt == leaseAt(prevLeases, lastReq.lease).expiresAt,
      events == prevEvents,
    }
  // (b): ruling 2026-12-19T03:43Z: a claim refused for admission (worker_mismatch) is not a violation
  val inv_C7b: bool =
    (and {
      lastReq.kind == KClaim,
      TASKS.contains(lastReq.task),
      unreleasedOf(prevLeases, lastReq.task).exists(i => endedForReq(i)),
      taskAt(prevTasks, lastReq.task).attempts < MAX_ATTEMPTS,
      outcome != "worker_mismatch",
    }) implies and {
      LEASE_IDS.exists(j => and {
        not(prevLeases.get(j).created),
        isUnreleased(leases.get(j)),
        leases.get(j).taskId == lastReq.task,
        leases.get(j).workerId == lastReq.worker,
      }),
      taskAt(tasks, lastReq.task).attempts == taskAt(prevTasks, lastReq.task).attempts + 1,
    }
  // (c), (d): a read of the task
  val inv_C7cd: bool =
    (lastReq.kind == KRead and TASKS.contains(lastReq.task)) implies
      unreleasedOf(prevLeases, lastReq.task).forall(i => endedForReq(i) implies and {
        replyTask == Set(if (taskAt(prevTasks, lastReq.task).attempts >= MAX_ATTEMPTS) TFailed else TQueued),
        SESSION_IDS.forall(x => {
          val s = prevSessions.get(x)
          (s.opened and s.leaseId == i and s.status == SRunning) implies replySess == Set(SInterrupted)
        }),
      })
  // (e): the expiry check changes no reported status
  val inv_C7e: bool =
    lastReq.kind == KSweep implies and {
      TASKS.forall(t => reportTask(tasks, leases, now, t) == reportTask(prevTasks, prevLeases, prevNow, t)),
      SESSION_IDS.forall(x => reportSession(leases, sessions, now, x) == reportSession(prevLeases, prevSessions, prevNow, x)),
    }

  /// C7c (new, owner 2026-12-19): "a lease_expired reply and an unrecorded expiry cannot both be true": whenever the
  /// control plane answers lease_expired for a lease (renew, session_open, session_events, claim replay), that lease's
  /// expiry is recorded (released, reason expired) in the same transaction.
  val inv_C7c: bool = and {
    (Set(KRenew, KOpen, KIngest).contains(lastReq.kind) and outcome == "lease_expired") implies and {
      leaseAt(leases, lastReq.lease).released,
      leaseAt(leases, lastReq.lease).releaseReason == RExpired,
    },
    (lastReq.kind == KClaim and outcome == "lease_expired") implies
      unreleasedOf(prevLeases, lastReq.task).forall(i => leases.get(i).released and leases.get(i).releaseReason == RExpired),
  }

  // C8: lease `l` of its task's last attempt has expired by `clock`: past its expiresAt, or released expired
  pure def lastExpired(l: Lease, clock: int): bool =
    l.created and l.attempt == MAX_ATTEMPTS and (pastDue(l, clock) or l.releaseReason == RExpired)
  // the same for the request of the last step, or shown ended by an earlier reply
  def lastEndedForReq(i: int): bool = or {
    lastExpired(prevLeases.get(i), prevNow),
    prevLeases.get(i).attempt == MAX_ATTEMPTS and prevShownExp.contains(i),
  }

  /// C8 (reworded on observations, S6-U04): a task is handed to a worker at most the maximum number of attempts: its
  /// attempts never exceed that maximum; once the lease of its last attempt has expired by the clock a request reads,
  /// or a reply has shown it ended, a read reports the task failed and it can not be claimed again; and once a reply
  /// or read has shown the task failed, every later reply about it says failed, whatever the clock does, it is never
  /// leased again and a cancel is refused.
  val inv_C8: bool = and { inv_C8max, inv_C8read, inv_C8stays, inv_C8noclaim, inv_C8cancel }
  val inv_C8max: bool = TASKS.forall(t => tasks.get(t).attempts <= MAX_ATTEMPTS)
  // a read after the last attempt's expiry reports failed
  val inv_C8read: bool =
    (lastReq.kind == KRead and TASKS.contains(lastReq.task)) implies
      LEASE_IDS.forall(i => (prevLeases.get(i).taskId == lastReq.task and lastEndedForReq(i)) implies replyTask == Set(TFailed))
  // shown failed stays failed (RULINGS-2026-12-17T2300Z: "a task can not become unfailed"), judged on replies
  val inv_C8stays: bool =
    TASKS.forall(t => prevShownFail.contains(t) implies and {
      (lastReq.task == t and replyTask != Set()) implies replyTask == Set(TFailed),
      LEASE_IDS.forall(j => (leases.get(j).created and not(prevLeases.get(j).created)) implies leases.get(j).taskId != t),
      (lastReq.kind == KCancel and lastReq.task == t) implies outcome == "bad_state",
    })
  // it can not be claimed again: the step creates no lease of that task
  val inv_C8noclaim: bool =
    LEASE_IDS.forall(i => lastEndedForReq(i) implies
      LEASE_IDS.forall(j => (leases.get(j).created and not(prevLeases.get(j).created)) implies
        leases.get(j).taskId != prevLeases.get(i).taskId))
  // a cancel whose own request reads the last attempt's lease ended is refused failed (owner ruling 2026-12-17T21:33Z Q-D)
  val inv_C8cancel: bool =
    (lastReq.kind == KCancel and TASKS.contains(lastReq.task)) implies
      LEASE_IDS.forall(i => (prevLeases.get(i).taskId == lastReq.task and lastEndedForReq(i))
        implies (outcome == "bad_state" and replyTask == Set(TFailed)))

  // ---------------------------------------------------------------- witnesses (reachability; one per run)

  /// C1: two leases of one task held by two different workers, one of them still unreleased.
  val w_C1_twoLeasesOneTask: bool = TASKS.exists(t => LEASE_IDS.exists(i => LEASE_IDS.exists(j => and {
    i != j,
    leases.get(i).created,
    leases.get(j).created,
    leases.get(i).taskId == t,
    leases.get(j).taskId == t,
    leases.get(i).workerId != leases.get(j).workerId,
    isUnreleased(leases.get(j)),
  })))

  /// C2: a renew changed a lease's expiresAt.
  val w_C2_renewExtends: bool = and {
    lastReq.kind == KRenew,
    LEASE_IDS.exists(i => prevLeases.get(i).created and leases.get(i).expiresAt > prevLeases.get(i).expiresAt),
  }

  /// C2: a worker whose lease of a task was released sends a renew or fresh events with it while another worker
  /// holds the task's unreleased lease; nothing changes.
  val w_C2_staleFrameRefused: bool = and {
    Set(KRenew, KIngest).contains(lastReq.kind),
    LEASE_IDS.contains(lastReq.lease),
    prevLeases.get(lastReq.lease).created,
    prevLeases.get(lastReq.lease).released,
    prevLeases.get(lastReq.lease).workerId == lastReq.worker,
    unreleasedOf(prevLeases, prevLeases.get(lastReq.lease).taskId)
      .exists(j => prevLeases.get(j).workerId != lastReq.worker),
    lastReq.kind == KIngest implies and {
      sessionAt(prevSessions, lastReq.session).opened,
      sessionAt(prevSessions, lastReq.session).leaseId == lastReq.lease,
      lastBatch.select(i => not(storedIn(prevEvents, i))) != [],
    },
    u1Unchanged,
  }

  /// C3: a session stored a result item after at least one other item.
  val w_C3_resultAfterEvents: bool =
    SESSION_IDS.exists(x => resultRowsOf(events, x) != [] and rowsOf(events, x).length() >= 2)

  /// C4: a result item whose payload status is aborted settled the session aborted, the lease failed and the task
  /// failed.
  val w_C4_abortedPayloadSettles: bool = SESSION_IDS.exists(x => and {
    resultRowsOf(events, x).select(r => r.payload == PAborted) != [],
    sessions.get(x).status == SAborted,
    leaseAt(leases, sessions.get(x).leaseId).releaseReason == RFailed,
    taskAt(tasks, sessions.get(x).taskId).status == TFailed,
  })

  /// C5 (R2-U01, was w_C5_gapBatchStoredPrefix): a batch that resends an id already stored (a lost ack) and carries a
  /// new one stored the new one and skipped the stored one.
  val w_C5_resendSkipsStored: bool = and {
    lastReq.kind == KIngest,
    events.length() > prevEvents.length(),
    lastBatch.select(i => storedIn(prevEvents, i)) != [],
  }

  /// C5 (R2-U04, design v0.md section 5, `[D]` Ivan 2026-12-20): a session_events frame of the session's own worker
  /// and lease, carrying an id stored under another session beside an id not stored yet, is refused bad_frame and
  /// stores nothing.
  val w_C5_foreignIdRefused: bool = and {
    lastReq.kind == KIngest,
    sessionAt(prevSessions, lastReq.session).opened,
    sessionAt(prevSessions, lastReq.session).workerId == lastReq.worker,
    sessionAt(prevSessions, lastReq.session).leaseId == lastReq.lease,
    lastBatch.select(i => prevEvents.select(e => e.id == i and e.sessionId != lastReq.session) != []) != [],
    lastBatch.select(i => not(storedIn(prevEvents, i))) != [],
    outcome == "bad_frame",
    events == prevEvents,
  }

  /// C6: a task stored leased or running whose lease is past its expiresAt, unrecorded, counts as queued.
  val w_C6_expiredCountsQueued: bool = TASKS.exists(t => and {
    Set(TLeased, TRunning).contains(tasks.get(t).status),
    reportTask(tasks, leases, now, t) == TQueued,
  })

  /// C7: another worker claimed a task whose unreleased lease was past its expiresAt and not yet recorded by the
  /// expiry check: two workers of one task in flight, the old one ended by the clock.
  val w_C7_takeoverUnswept: bool = and {
    lastReq.kind == KClaim,
    LEASE_IDS.exists(i => and {
      pastDue(prevLeases.get(i), prevNow),
      prevLeases.get(i).taskId == lastReq.task,
      prevLeases.get(i).workerId != lastReq.worker,
      LEASE_IDS.exists(j => isUnreleased(leases.get(j)) and not(prevLeases.get(j).created) and leases.get(j).workerId == lastReq.worker),
    }),
  }

  /// C7 (owner ruling 2026-12-17T21:33Z, Q-B): the worker whose lease just expired, unrecorded, claimed the same task
  /// again: a new lease of that worker, a new attempt.
  val w_C7_holderReclaims: bool = and {
    lastReq.kind == KClaim,
    LEASE_IDS.exists(i => and {
      pastDue(prevLeases.get(i), prevNow),
      prevLeases.get(i).taskId == lastReq.task,
      prevLeases.get(i).workerId == lastReq.worker,
      LEASE_IDS.exists(j => and {
        not(prevLeases.get(j).created),
        isUnreleased(leases.get(j)),
        leases.get(j).taskId == lastReq.task,
        leases.get(j).workerId == lastReq.worker,
        taskAt(tasks, lastReq.task).attempts == taskAt(prevTasks, lastReq.task).attempts + 1,
      }),
    }),
  }

  /// C8: the last attempt's lease is past its expiresAt, unrecorded, and the task already counts as failed.
  val w_C8_failedBeforeCheck: bool = LEASE_IDS.exists(i => and {
    pastDue(leases.get(i), now),
    leases.get(i).attempt == MAX_ATTEMPTS,
    Set(TLeased, TRunning).contains(taskAt(tasks, leases.get(i).taskId).status),
    reportTask(tasks, leases, now, leases.get(i).taskId) == TFailed,
  })

  /// C8 (reworded, S6-U04): a task a reply showed failed is read again after the clock stepped back below its last
  /// attempt's expiresAt, and the read still says failed.
  val w_C8_clockBackStaysFailed: bool = and {
    lastReq.kind == KRead,
    prevShownFail.contains(lastReq.task),
    LEASE_IDS.exists(i => and {
      prevLeases.get(i).created,
      prevLeases.get(i).taskId == lastReq.task,
      prevLeases.get(i).attempt == MAX_ATTEMPTS,
      prevNow < prevLeases.get(i).expiresAt,
    }),
    replyTask == Set(TFailed),
  }

  /// C7c (S6-U04): a lease_expired reply that recorded the expiry (released expired in the same step).
  val w_C7c_expiredReplyRecords: bool = and {
    Set(KRenew, KOpen, KIngest).contains(lastReq.kind),
    outcome == "lease_expired",
    isUnreleased(leaseAt(prevLeases, lastReq.lease)),
    leaseAt(leases, lastReq.lease).releaseReason == RExpired,
  }

  /// C7 (S6-U04): the holder renews a lease a reply has shown ended after the clock stepped back below its expiresAt;
  /// the renew is refused (no extension).
  val w_C7_shownStaysEnded: bool = and {
    lastReq.kind == KRenew,
    prevShownExp.contains(lastReq.lease),
    leaseAt(prevLeases, lastReq.lease).workerId == lastReq.worker,
    prevNow < leaseAt(prevLeases, lastReq.lease).expiresAt,
    leaseAt(leases, lastReq.lease).expiresAt == leaseAt(prevLeases, lastReq.lease).expiresAt,
  }

  /// C7/C8 (S6-U04, legal): an expiry no request read and no reply showed is undone by a backward clock step: the
  /// lease is live again by the new clock.
  val w_C8_unobservedExpiryUndone: bool = and {
    lastReq.kind == KClock,
    now < prevNow,
    LEASE_IDS.exists(i => and {
      pastDue(prevLeases.get(i), prevNow),
      not(prevShownExp.contains(i)),
      not(pastDue(leases.get(i), now)),
    }),
  }

  /// edge (C7): the expiry check records an expired lease: running session interrupted, task requeued.
  val e_sweepRecords: bool = and {
    lastReq.kind == KSweep,
    SESSION_IDS.exists(x => and {
      prevSessions.get(x).opened,
      prevSessions.get(x).status == SRunning,
      sessions.get(x).status == SInterrupted,
      taskAt(tasks, sessions.get(x).taskId).status == TQueued,
    }),
  }

  // ---------------------------------------------------------------- legal edge behaviour (observations)

  /// edge (C2): an unreleased lease past its expiresAt, not yet swept, refuses its holder's renew (lease_expired).
  val e_expiredUnsweptRenewRefused: bool = and {
    lastReq.kind == KRenew,
    LEASE_IDS.contains(lastReq.lease),
    isUnreleased(prevLeases.get(lastReq.lease)),
    prevLeases.get(lastReq.lease).workerId == lastReq.worker,
    prevLeases.get(lastReq.lease).taskId == lastReq.task,
    prevLeases.get(lastReq.lease).expiresAt <= prevNow,
    leaseAt(leases, lastReq.lease).expiresAt == leaseAt(prevLeases, lastReq.lease).expiresAt, // S6-U04: was u1Unchanged
    events == prevEvents,
  }

  /// edge (C2): a pure replay of events after the session's lease was released (a lost ack) changes nothing.
  val e_replayAfterRelease: bool = and {
    lastReq.kind == KIngest,
    pureReplay,
    sessionAt(prevSessions, lastReq.session).opened,
    leaseAt(prevLeases, sessionAt(prevSessions, lastReq.session).leaseId).released,
    u1Unchanged,
  }

  /// edge (C4): an admin cancel aborts a running session with no result item: lease cancelled, task cancelled.
  val e_cancelAbortsRunning: bool = and {
    lastReq.kind == KCancel,
    SESSION_IDS.exists(x => and {
      prevSessions.get(x).status == SRunning,
      prevSessions.get(x).opened,
      sessions.get(x).status == SAborted,
      resultRowsOf(events, x) == [],
    }),
  }

  /// edge (C8, owner ruling 2026-12-17T21:33Z, Q-D): admin cancel of a task whose last attempt's lease is past its
  /// expiresAt, unrecorded, is refused failed (S6-U04: by its reply, bad_state with status failed; recording the
  /// expiry in the same step is allowed).
  val e_cancelFailedRefused: bool = and {
    lastReq.kind == KCancel,
    TASKS.contains(lastReq.task),
    Set(TLeased, TRunning).contains(prevTasks.get(lastReq.task).status),
    outcome == "bad_state",
    replyTask == Set(TFailed),
    tasks.get(lastReq.task).status != TCancelled,
  }
}
