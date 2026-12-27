// docs/design/v0.md 800–836, 865–997, 1075–1094, 1143–1173, 1261–1272, 1280–1289.
module supervision {
  type Worker = A | B
  type Grant = Free | G1 | G2 | G3
  type Lease = Active | Expired | Cancelling | Released
  // publishing means a checkpoint is saved. Before that, expiry requeues the job.
  type Authority = { holder: Worker, grant: Grant, lease: Lease, publishing: bool }
  // Unlike a network outage, startup must drain residuals and reconfirm before recovery.
  type Link = Online | Offline | DaemonDown | Restarting
  type Child = Absent | Running | Stopping
  type Workspace = Empty | Created | Saved
  type Phase = Idle | Preparing | Recovering | Executing | HungAgent | HungTool | Steering
             | CrashWaiting | CrashConfirmed | Finishing | Failing | CancellingCleanup | Discarded
  type Outcome = NoneRecorded | Usable | Unusable | HarnessError
  type Preparation = Ready | UnsupportedModel | PrepFailed
  type Interruption = IdleAgent | IdleTool | ChildCrash | AgentError

  // The daemon's durable record outlives its connection and the child process.
  type Local = {
    grant: Grant, link: Link, phase: Phase, child: Child, workspace: Workspace,
    session: bool, resumes: int, outcome: Outcome,
  }

  pure val workers = Set(A, B)
  pure val RESUME_LIMIT = 2
  pure val idle: Local = {
    grant: Free, link: Online, phase: Idle, child: Absent, workspace: Empty,
    session: false, resumes: 0, outcome: NoneRecorded,
  }

  pure def canResume(count: int, limit: int): bool = count < limit

  // 958–959, 1075–1083. A takeover recovers publication; any other claim prepares a run.
  pure def assigned(g: Grant, publishing: bool): Local =
    { ...idle, grant: g, phase: if (publishing) Recovering else Preparing }

  pure def prepare(l: Local, result: Preparation): Local = match result {
    | Ready => { ...l, phase: Executing, child: Running, workspace: Created }
    | UnsupportedModel => { ...l, phase: Failing, workspace: Created }
    | PrepFailed => { ...l, phase: Failing }
  }

  // 885–895, 940–952. Record the reason before waiting for every process to exit.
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

  // 914–924, 946. A result or question can win the race with a stop request.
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

  // 907–912, 969–970. A socket loss leaves the run alone; daemon loss ends it.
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

  // 988–989, 1087–1091. Recovery continues publication or fails for lack of a
  // diff. It never starts an execution agent.
  action recover(w: Worker, ready: bool): bool = {
    val l = local.get(w)
    all {
      l.link == Online,
      l.phase == Recovering,
      change(w, if (ready) { ...l, phase: Finishing, workspace: Saved } else { ...l, phase: Failing }),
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

  // 817–836. A worker sends from its own record. Only the receiver compares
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

  // 918–924, 1168–1173. Publication itself belongs to publication.qnt.
  // Only after stopping and checkpointing may the workspace disappear.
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
          operational(l),
          l.workspace != Empty,
          not(l.session) or l.workspace == Saved,
          change(w, { ...l, workspace: Empty }),
        },
      },
    }
  }

  action report(w: Worker, delivered: bool): bool = {
    val l = local.get(w)
    val current = authority.grant == l.grant and authority.lease != Released
    val accepted = current and authority.lease != Expired
    val finish = l.workspace == Empty
    val response = if (not(delivered)) loseLink(l, Offline)
                   else if (not(current)) discard(l)
                   else if (not(accepted)) loseLink(l, Offline)
                   else if (finish) { ...idle, child: l.child }
                   else { ...l, workspace: Saved }
    all {
      l.link == Online,
      ending(l),
      l.child == Absent,
      finish or (l.workspace == Created and l.session),
      local' = local.set(w, response),
      // Publication wins even if its acknowledgement is lost.
      authority' = if (not(accepted)) authority
                   else if (finish) { ...authority, lease: Released, publishing: false }
                   else if (l.phase == Finishing) { ...authority, lease: Active, publishing: true }
                   else authority,
    }
  }

  // 415–418, 803–814. Reassignment changes no state of the displaced worker.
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
      recover(w, true),
      recover(w, false),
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
    authority' = { holder: A, grant: G1, lease: Active, publishing: false },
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
    authority' = { ...authority, lease: if (authority.lease == Cancelling) Released else Expired },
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

  invariant durableOutcome = workers.forall(w => {
    val l = local.get(w)
    and {
      l.outcome == Usable implies l.phase == Finishing,
      (l.outcome == Unusable or l.outcome == HarnessError) implies l.phase == Failing,
      (l.grant == authority.grant and l.phase == Finishing and l.workspace == Saved)
        implies (authority.publishing and authority.lease != Cancelling),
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
}
