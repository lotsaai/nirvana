// docs/design/v0.md 319–421, 528–626, 800–814, 1075–1094, 1146–1158, 1310–1345.
module control_plane {
  type Worker = A | B
  type JobId = First | Second
  type Grant = NoneYet | G1 | G2 | G3 | G4
  type Key = Original | Other | Fresh
  type Origin = NewBranch | TargetPr | Reply | Resume
  type Admission = ReplayFirst | ReplaySecond | Create | PrConflict | Refused
  type Status = Unissued | Queued | Leased | Running | Publishing | Cancelling
              | Completed | Failed | Cancelled | InputRequired
  type Lease = Unclaimed | Active | Expired | Settled | Revoked
  type Stage = NoPublication | PublishingWork | CheckpointUploaded | BranchPushed | PrCreated
  type Call = Renew | Start | Publish | Upload | Read | Push | Verify
            | Finish | Ask | Fail | ConfirmCancel
  type Answer = Ok | CancelPending | Absent | BadRequest | NotConnected
              | NoSuchExecution | StaleLease | LeaseExpired | BadTerminal

  // One grant names the lease/execution pair. A superseded grant is released as reassigned.
  type Allocation = { owner: Worker, job: JobId, recover: Grant, resume: Grant }
  type Job = {
    origin: Origin, status: Status, grant: Grant, lease: Lease,
    started: Set[Grant], checkpoints: Set[Grant],
    work: Grant, stage: Stage, inherited: Stage,
  }
  type Request = {
    sender: Worker, lease: Grant, execution: Grant, op: Call, key: Key,
    valid: bool, acceptedAgent: bool, matchingPr: bool,
  }
  type Decision = { answer: Answer, job: Job, renewed: bool }

  pure val jobs = Set(First, Second)
  pure val workers = Set(A, B)
  pure val finishes = Set(Finish, Ask, Fail, ConfirmCancel)
  pure val steps = Set(Start, Publish, Upload, Push, Verify)

  pure def fresh(origin: Origin): Job = {
    origin: origin, status: Queued, grant: NoneYet, lease: Unclaimed,
    started: Set(), checkpoints: Set(), work: NoneYet,
    stage: NoPublication, inherited: NoPublication,
  }

  pure val unissued = { ...fresh(NewBranch), status: Unissued }

  pure def terminal(j: Job): bool =
    Set(Completed, Failed, Cancelled, InputRequired).contains(j.status)

  pure def pushed(s: Stage): bool = s == BranchPushed or s == PrCreated

  pure def continues(j: Job): bool = j.origin == Reply or j.origin == Resume

  // 325–332, 562–564. After failure or cancellation, only the terminal
  // decision, creation key and grant can affect a later request in this model.
  pure def closeJob(j: Job, result: Status, release: Lease): Job = {
    val evidence = if (result == Failed or result == Cancelled) fresh(j.origin) else j
    { ...evidence, grant: j.grant, status: result, lease: release, inherited: NoPublication }
  }

  // 369–370, 1075–1078. Only a stored checkpoint keeps an expired job publishing.
  // The stage is retained, so a renewal before reassignment revives publication.
  pure def expire(j: Job): Job =
    if (j.lease != Active) j
    else if (j.status == Cancelling) closeJob(j, Cancelled, Revoked)
    else {
      ...j, lease: Expired,
      status: if (j.status == Publishing and j.stage != PublishingWork) Publishing else Queued,
    }

  pure def cancel(j: Job): Job =
    if (j.status == Queued) closeJob(j, Cancelled, Revoked)
    else if (j.status == Leased or j.status == Running) { ...j, status: Cancelling }
    else j

  // 591–598. Equality is scoped to one execution and operation. Rename its first
  // accepted key Original; every different key represents a new request.
  pure def recorded(j: Job, op: Call): bool = match op {
    | Start => j.started.contains(j.grant)
    | Publish => j.work == j.grant and j.work != NoneYet
    | Upload => j.checkpoints.contains(j.grant)
    | Push => pushed(j.stage) and not(pushed(j.inherited))
    | Verify => j.stage == PrCreated and j.inherited != PrCreated
    | _ => false
  }

  pure def replyFor(j: Job, op: Call): Answer =
    if ((op == Renew or op == Start) and j.status == Cancelling) CancelPending else Ok

  // 616–626. The result's question is present exactly for Ask; malformed pairs
  // fail content validation. A read names the grant authorized in the claim.
  pure def checkStep(j: Job, r: Request, conflict: bool, stored: bool): Answer = {
    val started = j.started.contains(j.grant)
    val ready = j.status == Publishing and j.checkpoints.contains(j.work)
    if (recorded(j, r.op)) {
      if (r.key != Original) BadRequest else replyFor(j, r.op)
    } else match r.op {
      | Renew => replyFor(j, Renew)
      | Read => if (stored) Ok else Absent
      | Upload => Ok
      | Start =>
          if (not(r.acceptedAgent)) BadRequest
          else if (j.status == Publishing) BadTerminal
          else replyFor(j, Start)
      | Publish => if (started) Ok else BadTerminal
      | Push => if (ready and not(pushed(j.stage))) Ok else BadTerminal
      | Verify =>
          if (j.stage != BranchPushed) BadTerminal
          else if (conflict or not(r.matchingPr)) BadRequest else Ok
      | Fail => if (started or r.acceptedAgent) Ok else BadRequest
      | ConfirmCancel =>
          if (not(started or r.acceptedAgent)) BadRequest
          else if (j.status == Cancelling) Ok else BadTerminal
      | _ => if (ready and j.stage != BranchPushed) Ok else BadTerminal
    }
  }

  pure def advance(j: Job, op: Call): Job = match op {
    | Renew => {
        val prior = if (j.stage != NoPublication) Publishing
                    else if (j.started.contains(j.grant)) Running else Leased
        { ...j, lease: Active, status: if (j.lease == Expired) prior else j.status }
      }
    | Read => j
    | Start => {
        ...j, status: if (j.status == Cancelling) Cancelling else Running,
        started: Set(j.grant),
      }
    | Publish => {
        ...j, status: Publishing, work: j.grant,
        stage: if (j.checkpoints.contains(j.grant)) CheckpointUploaded else PublishingWork,
      }
    | Upload => {
        ...j, checkpoints: j.checkpoints.union(Set(j.grant)),
        stage: if (j.stage == PublishingWork) CheckpointUploaded else j.stage,
      }
    | Push => { ...j, stage: BranchPushed }
    | Verify => { ...j, stage: PrCreated }
    | Finish => closeJob(j, Completed, Settled)
    | Ask => closeJob(j, InputRequired, Settled)
    | Fail => closeJob(j, Failed, Settled)
    | ConfirmCancel => closeJob(j, Cancelled, Settled)
  }

  var queue: JobId -> Job
  var issued: Grant -> Allocation
  var sockets: Set[Worker]
  // The answer belongs to the question, not to the deletable continuation.
  var reply: { execution: Grant, pr: bool }

  pure def peer(id: JobId): JobId = if (id == First) Second else First

  def ownsPr(j: Job): bool =
    j.origin == TargetPr or j.stage == PrCreated or (continues(j) and reply.pr)

  def reserved(id: JobId): bool = {
    val other = queue.get(peer(id))
    ownsPr(other) and not(terminal(other))
  }

  // 1310–1345. The second entry point has an answered question from before
  // this two-job window. Its archived checkpoint occupies the first grant.
  def source(id: JobId): Grant =
    if (not(continues(queue.get(id)))) NoneYet
    else if (id == First) G1 else reply.execution

  pure def authorized(r: Request, a: Allocation): bool = and {
    a.owner == r.sender,
    if (r.op == Read) r.execution != NoneYet and
      (r.execution == a.recover or r.execution == a.resume)
    else r.op == Renew or r.lease == r.execution,
  }

  def preflight(r: Request): Answer =
    if (not(r.valid)) BadRequest
    else if (not(sockets.contains(r.sender))) NotConnected
    else if (not(issued.keys().contains(r.lease))) NoSuchExecution
    else if (not(authorized(r, issued.get(r.lease)))) NoSuchExecution
    else Ok

  // 581–589, 802–808. Check 4 observes a due deadline only after checks 1–3.
  // The renew effect survives a refusal at 7, even on a repeated report.
  def decide(r: Request, due: bool): Decision = {
    val a = issued.get(r.lease)
    val before = queue.get(a.job)
    val gate = preflight(r)
    val j = if (gate == Ok and due) expire(before) else before
    val current = j.grant == r.lease
    val stored = j.checkpoints.contains(r.execution) or r.execution == a.resume
    val answer =
      if (gate != Ok) gate
      else if (current and j.lease == Settled and finishes.contains(r.op)) {
        if (r.key == Original) Ok else BadRequest
      } else if (not(current) or terminal(j)) StaleLease
      else if (j.lease == Expired and r.op != Renew) LeaseExpired
      else checkStep(j, r, reserved(a.job), stored)
    val live = gate == Ok and current and not(terminal(j))
    val apply = live and (answer == Ok or answer == CancelPending) and not(recorded(j, r.op))
    {
      answer: answer,
      renewed: live and (j.lease == Active or r.op == Renew),
      job: if (apply) advance(j, r.op) else j,
    }
  }

  def answer(r: Request): Answer =
    if (issued.keys().contains(r.lease)) decide(r, false).answer else preflight(r)

  pure def request(w: Worker, g: Grant, op: Call, key: Key): Request = {
    sender: w, lease: g, execution: g, op: op, key: key,
    valid: true, acceptedAgent: true, matchingPr: true,
  }

  action update(id: JobId, j: Job): bool = all {
    j != queue.get(id),
    queue' = queue.set(id, j),
    issued' = issued,
    sockets' = sockets,
    reply' = reply,
  }

  // Lost calls have no effect. Replays and refusals have observable answers
  // but need no extra state when they leave the job unchanged.
  action deliver(r: Request): bool = all {
    issued.keys().contains(r.lease),
    update(issued.get(r.lease).job, decide(r, false).job),
  }

  // Grants are compared only for equality. Allocate from opposite ends so
  // interleaving claims on unrelated jobs never permutes their grant names.
  def nextGrant(id: JobId): Grant = {
    val used = issued.keys()
    if (id == First) {
      if (not(used.contains(G1))) G1 else if (not(used.contains(G2))) G2
      else if (not(used.contains(G3))) G3 else G4
    } else {
      if (not(used.contains(G4))) G4 else if (not(used.contains(G3))) G3
      else if (not(used.contains(G2))) G2 else G1
    }
  }

  // 338, 372, 1075–1083. A takeover keeps the work and reads only its checkpoint.
  // A queued job starts over and reads only the execution that asked.
  action acquire(id: JobId, w: Worker): bool = {
    val j = queue.get(id)
    val g = nextGrant(id)
    val recovering = j.status == Publishing
    all {
      sockets.contains(w),
      not(issued.keys().contains(g)),
      j.status == Queued or j.lease == Expired,
      queue' = queue.set(id, if (recovering) {
        ...j, grant: g, lease: Active,
        inherited: if (pushed(j.stage)) j.stage else NoPublication,
        checkpoints: j.checkpoints.intersect(Set(j.work)),
      } else { ...fresh(j.origin), grant: g, lease: Active, status: Leased }),
      issued' = issued.put(g, {
        owner: w, job: id,
        recover: if (recovering) j.work else NoneYet,
        resume: if (recovering) NoneYet else source(id),
      }),
      reply' = reply,
      sockets' = sockets,
    }
  }

  // 323–324, 340. Expiry can requeue a job, but cannot make it unclaimed.
  action delete(id: JobId): bool = all {
    queue.get(id).status == Queued,
    queue.get(id).lease == Unclaimed,
    update(id, unissued),
  }

  pure def resumable(j: Job): bool =
    continues(j) and (j.status == Failed or j.status == Cancelled)

  // 510–515. Creating a job is one method, whether or not it names a PR.
  pure def method(origin: Origin): Origin = if (origin == TargetPr) NewBranch else origin

  // 511–516, 1312–1317. Keys are canonical while their jobs exist. Fresh
  // tests admission independently of the two slots available for creation.
  def admission(origin: Origin, key: Key): Admission = {
    val first = queue.get(First)
    val second = queue.get(Second)
    val busy = reserved(First) or reserved(Second)
    if (key == Original and first.status != Unissued)
      (if (method(origin) == method(first.origin)) ReplayFirst else Refused)
    else if (key == Other and second.status != Unissued)
      (if (method(origin) == method(second.origin)) ReplaySecond else Refused)
    else match origin {
      | NewBranch => Create
      | TargetPr => if (busy) PrConflict else Create
      | Reply =>
          if (first.status != InputRequired or reply.execution == first.work) Refused
          else if (ownsPr(first) and busy) PrConflict else Create
      | Resume =>
          if (reply.execution == NoneYet or jobs.exists(id =>
            source(id) == reply.execution and not(resumable(queue.get(id))))) Refused
          else if (reply.pr and busy) PrConflict else Create
    }
  }

  action create(origin: Origin): bool = {
    val first = queue.get(First)
    val id = if (origin == NewBranch or (origin == Resume and first.status == Unissued)) First else Second
    all {
      queue.get(id).status == Unissued,
      admission(origin, if (id == First) Original else Other) == Create,
      queue' = queue.set(id, fresh(origin)),
      reply' = if (origin == Reply) { execution: first.work, pr: ownsPr(first) } else reply,
      issued' = issued,
      sockets' = sockets,
    }
  }

  action socket(w: Worker): bool = all {
    sockets' = if (sockets.contains(w)) sockets.exclude(Set(w)) else sockets.union(Set(w)),
    queue' = queue,
    issued' = issued,
    reply' = reply,
  }

  action begin(origin: Origin, archivedPr: bool): bool = all {
    queue' = Map(First -> fresh(origin), Second -> unissued),
    reply' = { execution: if (origin == Resume) G1 else NoneYet, pr: archivedPr },
    issued' = (if (origin == Resume) Set(G1) else Set()).mapBy(g =>
      { owner: A, job: First, recover: NoneYet, resume: NoneYet }),
    sockets' = workers,
  }

  action init = any { begin(NewBranch, false), begin(Resume, false), begin(Resume, true) }

  action jobStep(id: JobId): bool = {
    val j = queue.get(id)
    any {
      delete(id),
      update(id, expire(j)),
      update(id, cancel(j)),
      acquire(id, A),
      acquire(id, B),
      all {
        j.lease == Active or j.lease == Expired,
        nondet op = (if (j.lease == Expired) Set(Renew) else steps.union(finishes)).oneOf()
        deliver(request(issued.get(j.grant).owner, j.grant, op, Original)),
      },
    }
  }

  action step = any {
    socket(A),
    socket(B),
    create(NewBranch),
    create(TargetPr),
    create(Reply),
    create(Resume),
    jobStep(First),
    jobStep(Second),
  }

  invariant exclusivePr = not(reserved(First) and reserved(Second))

  invariant pairedGrants = jobs.forall(id => {
    val j = queue.get(id)
    j.grant == NoneYet or (issued.keys().contains(j.grant) and issued.get(j.grant).job == id)
  })

  invariant lifecycle = jobs.forall(id => {
    val j = queue.get(id)
    and {
      terminal(j) == (j.lease == Settled or j.lease == Revoked),
      j.lease == Expired implies
        (j.status == (if (j.stage == NoPublication or j.stage == PublishingWork) Queued else Publishing)),
      j.status == Cancelling implies j.lease == Active,
      j.status == Running implies j.started.contains(j.grant),
      j.status == Publishing implies j.work != NoneYet,
      terminal(j) implies cancel(j) == j,
      j.lease == Revoked implies j.status == Cancelled,
    }
  })

  invariant publicationEvidence = jobs.forall(id => {
    val j = queue.get(id)
    and {
      j.stage != NoPublication implies j.started.contains(j.work),
      j.stage == PublishingWork implies (j.work == j.grant and not(j.checkpoints.contains(j.work))),
      (j.stage == CheckpointUploaded or pushed(j.stage)) implies j.checkpoints.contains(j.work),
      (j.status == Completed or j.status == InputRequired) implies
        (j.stage == CheckpointUploaded or j.stage == PrCreated),
    }
  })

  invariant continuation = {
    val first = queue.get(First)
    val second = queue.get(Second)
    and {
      second.origin == Reply implies (first.status == InputRequired and reply.execution == first.work),
      second.origin == Resume implies reply.execution != NoneYet,
      (continues(second) and source(First) == reply.execution) implies
        (resumable(first) or resumable(second)),
      (first.status == InputRequired and reply.execution == first.work) implies and {
        admission(Reply, Fresh) == Refused,
        reply.pr == ownsPr(first),
        second.status == Unissued implies admission(Resume, Other) == Create,
      },
      jobs.forall(id => {
        val j = queue.get(id)
        continues(j) and reply.pr implies ownsPr(j) and (terminal(j) or admission(TargetPr, Fresh) == PrConflict)
      }),
    }
  }

  invariant startReplay = jobs.forall(id => {
    val j = queue.get(id)
    (j.lease == Active and j.started.contains(j.grant)) implies {
      val w = issued.get(j.grant).owner
      val replay = decide(request(w, j.grant, Start, Original), false)
      val expected = if (j.status == Cancelling) CancelPending else Ok
      replay.job == j and replay.answer == (if (sockets.contains(w)) expected else NotConnected)
    }
  })

  pure def noEffect(d: Decision, j: Job, reason: Answer): bool =
    d.answer == reason and not(d.renewed) and d.job == j

  // 1340–1345. Compare every requested execution with the one named in this
  // claim, including after reassignment. A live holder always finds it stored.
  def readAccess(g: Grant, a: Allocation, j: Job): bool = {
    val r = request(a.owner, g, Read, Original)
    val other = if (a.owner == A) B else A
    val target = if (a.resume != NoneYet) a.resume else a.recover
    val foreign = decide({ ...r, sender: other, execution: target }, false)
    and {
      a.resume == NoneYet or a.recover == NoneYet,
      noEffect(foreign, j, if (sockets.contains(other)) NoSuchExecution else NotConnected),
      if (not(sockets.contains(a.owner)))
        noEffect(decide({ ...r, execution: target }, false), j, NotConnected)
      else Set(NoneYet, G1, G2, G3, G4).forall(x => {
        val d = decide({ ...r, execution: x }, false)
        if (x == NoneYet or (x != a.resume and x != a.recover)) noEffect(d, j, NoSuchExecution)
        else if (j.grant != g or terminal(j)) noEffect(d, j, StaleLease)
        else if (j.lease == Expired) noEffect(d, j, LeaseExpired)
        else and {
          d.renewed,
          d.job == j,
          d.answer == Ok,
        }
      }),
    }
  }

  // 546, 1080–1083. A takeover names only the work it recovers and never starts
  // an agent. Any other claim names only the execution that asked.
  def claimScope(g: Grant, a: Allocation, j: Job): bool =
    if (j.work == NoneYet or j.work == g) a.recover == NoneYet and a.resume == source(a.job)
    else {
      val start = decide(request(a.owner, g, Start, Original), false)
      and {
        a.recover == j.work,
        a.resume == NoneYet,
        j.lease == Active implies (start.answer == BadTerminal and start.renewed and start.job == j),
      }
    }

  // 581–589. A deadline competes with validation; an out-of-order result
  // competes with expiry. Neither a refusal nor a replay is a state variable.
  invariant checkOrder = issued.keys().forall(g => {
    val a = issued.get(g)
    val j = queue.get(a.job)
    val other = if (a.owner == A) B else A
    val finish = request(a.owner, g, Finish, Original)
    val wrong = if (sockets.contains(other)) NoSuchExecution else NotConnected
    and {
      noEffect(decide({ ...finish, valid: false }, true), j, BadRequest),
      noEffect(decide({ ...finish, sender: other }, true), j, wrong),
      readAccess(g, a, j),
      if (not(sockets.contains(a.owner))) noEffect(decide(finish, true), j, NotConnected)
      else if (g != j.grant or j.lease == Revoked) noEffect(decide(finish, false), j, StaleLease)
      else and {
        // A failed job no longer records which work its last grant recovered.
        j.status == Failed or claimScope(g, a, j),
        if (j.lease == Settled) and {
          noEffect(decide(finish, true), j, Ok),
          noEffect(decide({ ...finish, key: Other }, true), j, BadRequest),
          noEffect(decide({ ...finish, op: Renew }, false), j, StaleLease),
        }
        else {
          val cancelling = j.status == Cancelling
          val invalid = if (cancelling) finish else { ...finish, op: ConfirmCancel }
          val due = decide(invalid, true)
          val denied = decide(invalid, false)
          val accepted = decide({ ...finish, op: Fail }, false)
          and {
            not(due.renewed),
            if (cancelling) due.answer == StaleLease and due.job.status == Cancelled
            else due.answer == LeaseExpired and due.job.lease == Expired,
            if (j.lease == Expired) noEffect(accepted, j, LeaseExpired)
            else and {
              denied.answer == BadTerminal and denied.renewed and denied.job == j,
              accepted.answer == Ok and accepted.renewed,
              accepted.job.status == Failed and accepted.job.lease == Settled,
            },
          }
        },
      },
    }
  })

  observation revivedCandidate = jobs.exists(id => queue.get(id).lease == Expired)
  observation takeover = jobs.exists(id => {
    val j = queue.get(id)
    j.status == Publishing and j.work != j.grant and j.lease == Active
  })
  observation requeuedPublication = jobs.exists(id => {
    val j = queue.get(id)
    j.status == Queued and j.stage == PublishingWork
  })
  observation cancellingStart = jobs.exists(id => {
    val j = queue.get(id)
    j.status == Cancelling and j.started.contains(j.grant)
  })
  observation answered = queue.get(Second).origin == Reply
  observation resumed = queue.get(Second).origin == Resume
}
