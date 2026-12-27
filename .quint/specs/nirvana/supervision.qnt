// docs/design/v0.md 345–383, 414–424, 591–635, 815–852, 882–1013, 1109–1169,
// 1204–1236, 1328–1335, 1343–1349. The publication model owns transfer retries and remote effects.
module supervision {
  type Worker = A | B
  type Grant = Free | G1 | G2 | G3
  type Lease = Active | Expired | Cancelling | Released
  type Settlement = Unsettled | Succeeded | Failed | Cancelled
  // A stored checkpoint alone does not make publication durable on the control plane.
  type Authority = { holder: Worker, grant: Grant, lease: Lease, publishing: bool, settlement: Settlement }
  // Unlike a network outage, startup must drain residuals and reconfirm before recovery.
  type Link = Online | Offline | DaemonDown | Restarting
  type Child = Absent | Running | Stopping
  type Workspace = Empty | Created
  type Checkpoint = Pending | Stored | Verified | TransferFailed
  type Phase = Idle | Preparing | Recovering | Executing | HungAgent | HungTool | Steering
             | CrashWaiting | CrashConfirmed | Finishing | Failing | CancellingCleanup | Discarded
  type Outcome = NoneRecorded | Usable | Unusable | HarnessError
  type Preparation = Ready | UnsupportedModel | PrepFailed
  type Recovery = Restored | BaseUnavailable | DownloadFailed
  type Interruption = IdleAgent | IdleTool | ChildCrash | AgentError

  // The daemon's durable record outlives its connection and the child process.
  type Local = {
    grant: Grant, link: Link, phase: Phase, child: Child, workspace: Workspace,
    session: bool, resumes: int, outcome: Outcome, checkpoint: Checkpoint,
  }

  pure val workers = Set(A, B)
  pure val RESUME_LIMIT = 2
  pure val idle: Local = {
    grant: Free, link: Online, phase: Idle, child: Absent, workspace: Empty,
    session: false, resumes: 0, outcome: NoneRecorded, checkpoint: Pending,
  }

  pure def canResume(count: int, limit: int): bool = count < limit

  // 974–975, 1109–1119. A takeover recovers publication; any other claim prepares a run.
  pure def assigned(g: Grant, publishing: bool): Local =
    { ...idle, grant: g, phase: if (publishing) Recovering else Preparing }

  pure def prepare(l: Local, result: Preparation): Local = match result {
    | Ready => { ...l, phase: Executing, child: Running, workspace: Created }
    | UnsupportedModel => { ...l, phase: Failing, workspace: Created }
    | PrepFailed => { ...l, phase: Failing }
  }

  // 902–912, 956–968. Record the reason before waiting for every process to exit.
  pure def stop(l: Local, reason: Phase): Local = {
    ...l, phase: reason,
    child: if (l.child == Absent) Absent else Stopping,
  }

  pure def interrupt(l: Local, cause: Interruption): Local =
    if (cause == AgentError) stop({ ...l, outcome: HarnessError }, Failing)
    else if (not(l.session) or not(canResume(l.resumes, RESUME_LIMIT)))
      stop(l, Failing)
    else if (cause == ChildCrash) stop(l, CrashWaiting)
    else if (cause == IdleTool) stop(l, HungTool)
    else stop(l, HungAgent)

  // 931–933, 960–964. A result or question can win the race with a stop request.
  pure def record(l: Local, outcome: Outcome): Local = {
    val reason = if (outcome == Usable) Finishing else Failing
    stop({ ...l, outcome: outcome }, reason)
  }

  pure def discard(l: Local): Local =
    stop({ ...l, outcome: NoneRecorded }, Discarded)

  pure def confirmed(l: Local, cancelling: bool): Local = {
    val ready = { ...l, link: Online }
    if (cancelling and l.outcome == NoneRecorded and l.phase != Failing)
      stop(ready, CancellingCleanup)
    else if (l.phase == CrashWaiting) { ...ready, phase: CrashConfirmed }
    else ready
  }

  pure def inRun(l: Local): bool = l.phase == Executing or l.phase == Steering

  pure def operational(l: Local): bool = l.link == Online or l.link == Offline

  // 829–838, 893–895. A socket loss leaves the run alone; daemon loss ends it.
  pure def loseLink(l: Local, link: Link): Local = {
    val lost = { ...l, link: link }
    if (link == DaemonDown and inRun(l)) interrupt(lost, ChildCrash)
    else if (l.phase == CrashConfirmed) { ...lost, phase: CrashWaiting }
    else lost
  }

  pure def ending(l: Local): bool = Set(Finishing, Failing, CancellingCleanup).contains(l.phase)

  pure def recoverable(l: Local): bool = or {
    l.phase == HungAgent,
    l.phase == HungTool,
    l.phase == CrashConfirmed and l.link == Online,
  }

  var authority: Authority
  var local: Worker -> Local

  action change(w: Worker, updated: Local): bool = all {
    updated != local.get(w),
    local' = local.set(w, updated),
    authority' = authority,
  }

  action start(w: Worker, result: Preparation): bool = all {
    local.get(w).link == Online,
    local.get(w).phase == Preparing,
    change(w, prepare(local.get(w), result)),
  }

  // 1114–1138. Takeover fails if the required download fails or a required base is
  // unavailable. An empty bundle is valid. Takeover never starts an execution agent.
  action recover(w: Worker, result: Recovery): bool = {
    val l = local.get(w)
    all {
      l.link == Online,
      l.phase == Recovering,
      change(w, if (result == Restored) { ...l, phase: Finishing, workspace: Created, checkpoint: Verified }
                else { ...l, phase: Failing }),
    }
  }

  action interruption(w: Worker, cause: Interruption): bool = {
    val l = local.get(w)
    all {
      operational(l),
      inRun(l),
      change(w, interrupt(l, cause)),
    }
  }

  action progress(w: Worker): bool = {
    val l = local.get(w)
    all {
      operational(l),
      inRun(l),
      l.session,
      change(w, { ...l, resumes: 0, phase: Executing }),
    }
  }

  action outcome(w: Worker, result: Outcome): bool = {
    val l = local.get(w)
    all {
      operational(l),
      l.session,
      l.child != Absent,
      l.outcome == NoneRecorded,
      not(Set(Discarded, CrashWaiting, CrashConfirmed).contains(l.phase)),
      change(w, record(l, result)),
    }
  }

  action resume(w: Worker): bool = {
    val l = local.get(w)
    all {
      operational(l),
      l.child == Absent,
      recoverable(l),
      change(w, {
        ...l, phase: if (l.phase == HungTool) Steering else Executing,
        child: Running, resumes: l.resumes + 1,
      }),
    }
  }

  // 815–852. A worker sends from its own record. Only the receiver compares
  // the grant. Lost answers can leave a renewed lease and an offline worker.
  action renew(w: Worker, delivered: bool): bool = {
    val l = local.get(w)
    val stale = authority.grant != l.grant or authority.lease == Released
    val result = if (stale) discard({ ...l, link: Online })
                 else confirmed(l, authority.lease == Cancelling)
    all {
      l.link != DaemonDown,
      l.link != Restarting or l.child == Absent,
      l.grant != Free,
      l.phase != Discarded,
      local' = local.set(w, if (delivered) result else if (l.link == Restarting) l else loseLink(l, Offline)),
      authority' = if (not(stale) and authority.lease == Expired)
                     { ...authority, lease: Active } else authority,
    }
  }

  // 421–424, 609–622, 1164–1169, 1229–1234. Collapse the transfer retries into
  // their final result. Failure of an optional upload never changes the outcome.
  action uploadCheckpoint(w: Worker, stored: bool): bool = {
    val l = local.get(w)
    all {
      l.link == Online,
      ending(l),
      l.child == Absent,
      l.workspace == Created,
      l.session,
      l.checkpoint == Pending,
      change(w, if (stored) { ...l, checkpoint: Stored }
                else { ...l, checkpoint: TransferFailed, phase: if (l.phase == Finishing) Failing else l.phase }),
    }
  }

  // 935–940, 1229–1234, 1328–1335. Cleanup waits for the process boundary and
  // for either verified publication or the outcome of a best-effort transfer.
  action cleanup(w: Worker): bool = {
    val l = local.get(w)
    all {
      l.link != DaemonDown,
      l.child == Absent,
      any {
        all {
          l.phase == Discarded,
          change(w, { ...idle, link: l.link, child: l.child }),
        },
        all {
          ending(l),
          l.link == Online,
          l.workspace == Created,
          if (l.phase == Finishing) l.checkpoint == Verified
          else not(l.session) or Set(Stored, TransferFailed).contains(l.checkpoint),
          change(w, { ...l, workspace: Empty }),
        },
      },
    }
  }

  action publish(w: Worker, delivered: bool): bool = sendReport(w, true, delivered)

  action report(w: Worker, delivered: bool): bool = sendReport(w, false, delivered)

  // 545–556, 591–608, 626–635. Storage changes no authoritative phase. Only
  // an accepted publication report does, even if the worker misses its answer.
  action sendReport(w: Worker, isPublishing: bool, delivered: bool): bool = {
    val l = local.get(w)
    val current = authority.grant == l.grant and authority.lease != Released
    val accepted = current and authority.lease != Expired and (
      isPublishing or l.phase == Failing or (l.phase == Finishing and authority.publishing)
      or (l.phase == CancellingCleanup and authority.lease == Cancelling)
    )
    val settlement = if (l.phase == Finishing) Succeeded
                     else if (l.phase == Failing) Failed else Cancelled
    val response = if (not(delivered)) loseLink(l, Offline)
                   else if (not(current)) discard(l)
                   else if (not(accepted)) loseLink(l, Offline)
                   else if (isPublishing) { ...l, checkpoint: Verified }
                   else idle
    all {
      l.link == Online,
      ending(l),
      l.child == Absent,
      if (isPublishing) l.phase == Finishing and l.checkpoint == Stored
      else l.workspace == Empty,
      local' = local.set(w, response),
      authority' = if (not(accepted)) authority
                   else if (isPublishing) { ...authority, lease: Active, publishing: true }
                   else { ...authority, lease: Released, publishing: false, settlement: settlement },
    }
  }

  // 378–380, 823–828. Reassignment changes no state of the displaced worker.
  action claim(w: Worker, delivered: bool): bool = {
    val g = if (authority.grant == G1) G2 else G3
    all {
      local.get(w).phase == Idle,
      local.get(w).link == Online,
      authority.lease == Expired,
      authority.grant != G3,
      authority' = { ...authority, holder: w, grant: g, lease: Active },
      local' = if (delivered) local.set(w, assigned(g, authority.publishing)) else local,
    }
  }

  action runStep(w: Worker): bool = {
    any {
      {
        nondet result = Set(Ready, UnsupportedModel, PrepFailed).oneOf()
        start(w, result)
      },
      {
        nondet result = Set(Restored, BaseUnavailable, DownloadFailed).oneOf()
        recover(w, result)
      },
      {
        nondet cause = Set(IdleAgent, IdleTool, ChildCrash, AgentError).oneOf()
        interruption(w, cause)
      },
      progress(w),
      outcome(w, Usable),
      outcome(w, Unusable),
      resume(w),
      cleanup(w),
      {
        nondet delivered = Bool.oneOf()
        any {
          renew(w, delivered),
          uploadCheckpoint(w, delivered),
          publish(w, delivered),
          report(w, delivered),
          claim(w, delivered),
        }
      },
    }
  }

  // Session announcement and worker steering are not progress.
  action sessionStarted(w: Worker): bool = all {
    operational(local.get(w)),
    local.get(w).phase == Executing,
    change(w, { ...local.get(w), session: true }),
  }

  action steer(w: Worker): bool = all {
    local.get(w).phase == Steering,
    operational(local.get(w)),
    change(w, { ...local.get(w), phase: Executing }),
  }

  // Windows can finish the stop while down; Unix startup can finish it after restart.
  action stopped(w: Worker): bool = all {
    local.get(w).child == Stopping,
    change(w, { ...local.get(w), child: Absent }),
  }

  action restart(w: Worker): bool = all {
    local.get(w).link == DaemonDown,
    change(w, { ...local.get(w), link: Restarting }),
  }

  action linkStep(w: Worker): bool = {
    val l = local.get(w)
    any {
      all {
        l.link == Online,
        change(w, loseLink(l, Offline)),
      },
      all {
        l.link != DaemonDown,
        change(w, loseLink(l, DaemonDown)),
      },
      restart(w),
      all {
        l.link == Offline or l.link == Restarting,
        l.child == Absent,
        l.phase == Idle or l.phase == Discarded,
        change(w, { ...l, link: Online }),
      },
    }
  }

  action workerStep(w: Worker): bool = any {
    sessionStarted(w),
    steer(w),
    stopped(w),
    linkStep(w),
    runStep(w),
  }

  action init = all {
    authority' = { holder: A, grant: G1, lease: Active, publishing: false, settlement: Unsettled },
    local' = Map(A -> assigned(G1, false), B -> idle),
  }

  action cancel = all {
    authority.lease == Active,
    not(authority.publishing),
    authority' = { ...authority, lease: Cancelling },
    local' = local,
  }

  action expire = all {
    authority.lease == Active or authority.lease == Cancelling,
    authority' = if (authority.lease == Cancelling)
                   { ...authority, lease: Released, settlement: Cancelled }
                 else { ...authority, lease: Expired },
    local' = local,
  }

  action step = any {
    workerStep(A),
    workerStep(B),
    cancel,
    expire,
  }

  invariant processSafety = workers.forall(w => {
    val l = local.get(w)
    and {
      l.child != Absent implies (l.workspace == Created and l.grant != Free),
      (l.child == Running) iff inRun(l),
      not(operational(l)) implies l.child != Running,
      l.checkpoint != Pending implies l.child == Absent,
      (l.grant == authority.grant and authority.publishing) implies
        (l.child == Absent and Set(Recovering, Finishing, Failing).contains(l.phase)),
      (l.grant == authority.grant and l.phase == Recovering) implies authority.publishing,
    }
  })

  invariant resumeSafety = workers.forall(w => {
    val l = local.get(w)
    and {
      l.resumes <= RESUME_LIMIT,
      l.resumes > 0 implies l.session,
      l.phase == Steering implies l.resumes > 0,
      l.phase == CrashConfirmed implies l.link == Online,
      l.phase == CrashWaiting implies l.child != Running,
      (l.phase == CrashWaiting or l.phase == CrashConfirmed) implies
        (l.session and l.resumes < RESUME_LIMIT),
    }
  })

  invariant durableOutcome = (authority.lease == Released iff authority.settlement != Unsettled) and workers.forall(w => {
    val l = local.get(w)
    and {
      l.outcome == Usable implies
        (l.phase == Finishing or (l.phase == Failing and l.checkpoint == TransferFailed)),
      (l.outcome == Unusable or l.outcome == HarnessError) implies l.phase == Failing,
      (l.phase == Finishing and l.workspace == Empty) implies l.checkpoint == Verified,
      (l.grant == authority.grant and authority.lease != Released and l.phase == Finishing and l.checkpoint == Verified)
        implies (authority.publishing and authority.lease != Cancelling),
      (ending(l) and l.phase != Finishing and l.workspace == Empty and l.session)
        implies Set(Stored, TransferFailed).contains(l.checkpoint),
      l.phase == Discarded implies (l.child != Running and l.outcome == NoneRecorded),
    }
  })

  observation offlineSteer = workers.exists(w => local.get(w).phase == Steering and local.get(w).link == Offline)
  observation offlineHang = workers.exists(w => local.get(w).phase == HungAgent and local.get(w).link == Offline)
  observation waiting = workers.exists(w => local.get(w).phase == CrashWaiting)
  observation confirmedCrash = workers.exists(w => local.get(w).phase == CrashConfirmed)
  observation exhausted = workers.exists(w => local.get(w).resumes == RESUME_LIMIT and local.get(w).phase == Failing)
  observation missingSession = workers.exists(w => not(local.get(w).session) and local.get(w).child == Stopping and local.get(w).phase == Failing)
  observation durable = workers.exists(w => local.get(w).outcome == Usable and local.get(w).link == DaemonDown)
  observation cancelRace = local.get(authority.holder).outcome == Usable and authority.lease == Cancelling
  observation displaced = workers.exists(w => local.get(w).child == Running and local.get(w).grant != authority.grant)
  observation staleStop = workers.exists(w => local.get(w).phase == Discarded and local.get(w).child == Stopping)
  observation takeover = workers.exists(w => local.get(w).phase == Recovering)
  observation storedBeforePublication = workers.exists(w => {
    val l = local.get(w)
    l.phase == Finishing and l.checkpoint == Stored and l.grant == authority.grant and not(authority.publishing)
  })
  observation failedWithoutCheckpoint = workers.exists(w => {
    val l = local.get(w)
    l.phase == Failing and l.session and l.workspace == Empty and l.checkpoint == TransferFailed
  })
  observation cancelledWithoutCheckpoint = workers.exists(w => {
    val l = local.get(w)
    l.phase == CancellingCleanup and l.session and l.workspace == Empty and l.checkpoint == TransferFailed
  })
}
