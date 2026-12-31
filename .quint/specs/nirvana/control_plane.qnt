// docs/design/v0.md 291–336, 338–429, 494–521, 533–635, 815–828, 1118–1151, 1223–1233, 1387–1421.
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
  type Call = Start | Publish | Finish | Ask | Fail | ConfirmCancel
  type Answer = Ok | CancelPending | Stale | BadRequest | NotConnected
              | NoSuchExecution | StaleLease | LeaseExpired | BadTerminal

  // One grant names the lease/execution pair. A superseded grant is released as reassigned.
  type Allocation = { owner: Worker, job: JobId, recover: Grant, resume: Grant }
  type Job = {
    origin: Origin, status: Status, grant: Grant, lease: Lease,
    started: Set[Grant], work: Grant, pr: bool, targetBranch: bool,
  }
  type Request = {
    sender: Worker, lease: Grant, execution: Grant, op: Call, key: Key,
    valid: bool, acceptedAgent: bool, hasCommit: bool, hasPr: bool, matchingPr: bool,
  }
  type Decision = { answer: Answer, job: Job, renewed: bool }
  type Entry = { status: Answer, download: Grant }
  type Batch = { answer: Answer, entries: Grant -> Entry, updated: JobId -> Job }

  pure val jobs = Set(First, Second)
  pure val workers = Set(A, B)
  pure val finishes = Set(Finish, Ask, Fail, ConfirmCancel)

  pure def fresh(origin: Origin, target: bool): Job = {
    origin: origin, status: Queued, grant: NoneYet, lease: Unclaimed,
    started: Set(), work: NoneYet, pr: target, targetBranch: not(target),
  }

  pure val unissued = { ...fresh(NewBranch, false), status: Unissued }

  pure def terminal(j: Job): bool =
    Set(Completed, Failed, Cancelled, InputRequired).contains(j.status)

  pure def continues(j: Job): bool = j.origin == Reply or j.origin == Resume

  pure def closeJob(j: Job, result: Status, release: Lease): Job =
    { ...j, status: result, lease: release }

  // 366–380. An upload alone never makes publication durable.
  pure def expire(j: Job): Job =
    if (j.lease != Active) j
    else if (j.status == Cancelling) closeJob(j, Cancelled, Revoked)
    else {
      ...j, lease: Expired,
      status: if (j.status == Publishing) Publishing else Queued,
    }

  pure def cancel(j: Job): Job =
    if (j.status == Queued) closeJob(j, Cancelled, Revoked)
    else if (j.status == Leased or j.status == Running) { ...j, status: Cancelling }
    else j

  // 594–601. Equality is scoped to one execution and operation. Rename its first
  // accepted key Original; every different key represents a new request.
  pure def recorded(j: Job, op: Call): bool = match op {
    | Start => j.started.contains(j.grant)
    | Publish => j.work == j.grant and j.work != NoneYet
    | _ => false
  }

  pure def replyFor(j: Job, op: Call): Answer =
    if (op == Start and j.status == Cancelling) CancelPending else Ok

  // 625–635. Ask includes a question; malformed envelopes fail check 1.
  pure def checkStep(j: Job, r: Request, conflict: bool, stored: bool): Answer = {
    val started = j.started.contains(j.grant)
    if (recorded(j, r.op)) {
      if (r.key != Original) BadRequest else replyFor(j, r.op)
    } else match r.op {
      | Start =>
          if (not(r.acceptedAgent)) BadRequest
          else if (j.status == Publishing) BadTerminal
          else replyFor(j, Start)
      | Publish =>
          if (started and stored and (j.status == Running or j.status == Cancelling)) Ok
          else BadTerminal
      | _ =>
          if (r.op == Fail or r.op == ConfirmCancel) {
            if (r.hasCommit or r.hasPr or not(started or r.acceptedAgent)) BadRequest
            else if (r.op == ConfirmCancel and j.status != Cancelling) BadTerminal
            else Ok
          } else if (j.status != Publishing) BadTerminal
          else if (r.hasCommit and not(r.hasPr)) BadRequest
          else if (r.hasPr and (conflict or not(r.matchingPr))) BadRequest
          else Ok
    }
  }

  pure def advance(j: Job, r: Request): Job = match r.op {
    | Start => {
        ...j, status: if (j.status == Cancelling) Cancelling else Running,
        started: Set(j.grant),
      }
    | Publish => { ...j, status: Publishing, work: j.grant }
    | Fail => closeJob(j, Failed, Settled)
    | ConfirmCancel => closeJob(j, Cancelled, Settled)
    | _ => closeJob({ ...j, pr: j.pr or r.hasPr },
        if (r.op == Ask) InputRequired else Completed, Settled)
  }

  var queue: JobId -> Job
  var issued: Grant -> Allocation
  var sockets: Set[Worker]
  var checkpoints: Set[Grant]
  // The answer belongs to the question, not to the deletable continuation.
  var reply: { execution: Grant, pr: bool }

  pure def peer(id: JobId): JobId = if (id == First) Second else First

  pure def ownsPr(j: Job): bool = j.pr

  def reserved(id: JobId): bool = {
    val other = queue.get(peer(id))
    ownsPr(other) and not(terminal(other))
  }

  // 1387–1421. The second entry point has an answered question from before
  // this two-job window. Its archived checkpoint occupies the first grant.
  def source(id: JobId): Grant =
    if (not(continues(queue.get(id)))) NoneYet
    else if (id == First) G1 else reply.execution

  def preflight(r: Request): Answer =
    if (not(r.valid)) BadRequest
    else if (not(sockets.contains(r.sender))) NotConnected
    else if (not(issued.keys().contains(r.lease))) NoSuchExecution
    else if (issued.get(r.lease).owner != r.sender or r.lease != r.execution) NoSuchExecution
    else Ok

  // 582–590, 815–821. Check 4 observes a due deadline only after checks 1–3.
  // The renew effect survives a refusal at 7, even on a repeated report.
  def decide(r: Request, due: bool): Decision = {
    val a = issued.get(r.lease)
    val before = queue.get(a.job)
    val gate = preflight(r)
    val j = if (gate == Ok and due) expire(before) else before
    val current = j.grant == r.lease
    val answer =
      if (gate != Ok) gate
      else if (current and j.lease == Settled and finishes.contains(r.op)) {
        if (r.key == Original) Ok else BadRequest
      } else if (not(current) or terminal(j)) StaleLease
      else if (j.lease == Expired) LeaseExpired
      else checkStep(j, r, reserved(a.job), checkpoints.contains(j.grant))
    val live = gate == Ok and current and not(terminal(j))
    val apply = live and (answer == Ok or answer == CancelPending) and not(recorded(j, r.op))
    {
      answer: answer,
      renewed: live and j.lease == Active,
      job: if (apply) advance(j, r) else j,
    }
  }

  def answer(r: Request): Answer =
    if (issued.keys().contains(r.lease)) decide(r, false).answer else preflight(r)

  pure def request(w: Worker, g: Grant, op: Call, key: Key): Request = {
    sender: w, lease: g, execution: g, op: op, key: key,
    valid: true, acceptedAgent: true, hasCommit: false, hasPr: false, matchingPr: true,
  }

  pure def download(a: Allocation): Grant =
    if (a.recover != NoneYet) a.recover else a.resume

  pure def revive(j: Job): Job =
    if (j.lease != Expired) j
    else { ...j, lease: Active, status: if (j.status == Publishing) Publishing
      else if (j.started.contains(j.grant)) Running else Leased }

  // 495, 574–593. Validate the entire batch before applying any deadline.
  def batch(w: Worker, ids: Set[Grant], due: Set[Grant]): Batch = {
    val gate = if (ids == Set()) BadRequest
      else if (not(sockets.contains(w))) NotConnected
      else if (not(ids.subseteq(issued.keys()))) NoSuchExecution
      else if (ids.exists(g => issued.get(g).owner != w)) NoSuchExecution
      else Ok
    val updated = if (gate != Ok) queue else jobs.mapBy(id => {
      val j = queue.get(id)
      if (not(ids.contains(j.grant))) j
      else revive(if (due.contains(j.grant)) expire(j) else j)
    })
    val entries = (if (gate == Ok) ids else Set()).mapBy(g => {
      val a = issued.get(g)
      val j = updated.get(a.job)
      if (j.grant != g or terminal(j)) { status: Stale, download: NoneYet }
      else { status: if (j.status == Cancelling) CancelPending else Ok, download: download(a) }
    })
    { answer: gate, entries: entries, updated: updated }
  }

  action renew(w: Worker, ids: Set[Grant]): bool = {
    val b = batch(w, ids, Set())
    all {
      b.answer == Ok,
      queue' = b.updated,
      issued' = issued,
      checkpoints' = checkpoints,
      sockets' = sockets,
      reply' = reply,
    }
  }

  // 306–312, 591–593. A previously issued upload may land after reassignment.
  action upload(g: Grant): bool = all {
    issued.keys().contains(g),
    not(checkpoints.contains(g)),
    checkpoints' = checkpoints.union(Set(g)),
    queue' = queue,
    issued' = issued,
    sockets' = sockets,
    reply' = reply,
  }

  action update(id: JobId, j: Job): bool = all {
    j != queue.get(id),
    queue' = queue.set(id, j),
    issued' = issued,
    checkpoints' = checkpoints,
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

  // 494, 1118–1128. A takeover keeps the work and reads only its checkpoint.
  // A queued job starts over and reads only the execution that asked.
  action acquire(id: JobId, w: Worker): bool = {
    val j = queue.get(id)
    val g = nextGrant(id)
    val recovering = j.status == Publishing
    all {
      sockets.contains(w),
      not(issued.keys().contains(g)),
      j.status == Queued or j.lease == Expired,
      queue' = queue.set(id, { ...j, grant: g, lease: Active,
        status: if (recovering) Publishing else Leased,
        started: if (recovering) j.started else Set() }),
      checkpoints' = checkpoints,
      issued' = issued.put(g, {
        owner: w, job: id,
        recover: if (recovering) j.work else NoneYet,
        resume: if (recovering) NoneYet else source(id),
      }),
      reply' = reply,
      sockets' = sockets,
    }
  }

  // 342–344, 359. Expiry can requeue a job, but cannot make it unclaimed.
  action delete(id: JobId): bool = all {
    queue.get(id).status == Queued,
    queue.get(id).lease == Unclaimed,
    update(id, unissued),
  }

  pure def resumable(j: Job): bool =
    continues(j) and (j.status == Failed or j.status == Cancelled)

  // 516–521. Creating a job is one method, whether or not it names a PR.
  pure def method(origin: Origin): Origin = if (origin == TargetPr) NewBranch else origin

  // 516–521, 1387–1394. Keys are canonical while their jobs exist. Fresh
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
    val target = origin == TargetPr or (origin == Reply and ownsPr(first)) or (origin == Resume and reply.pr)
    all {
      queue.get(id).status == Unissued,
      admission(origin, if (id == First) Original else Other) == Create,
      queue' = queue.set(id, fresh(origin, target)),
      checkpoints' = checkpoints,
      reply' = if (origin == Reply) { execution: first.work, pr: ownsPr(first) } else reply,
      issued' = issued,
      sockets' = sockets,
    }
  }

  action socket(w: Worker): bool = all {
    sockets' = if (sockets.contains(w)) sockets.exclude(Set(w)) else sockets.union(Set(w)),
    queue' = queue,
    checkpoints' = checkpoints,
    issued' = issued,
    reply' = reply,
  }

  action begin(origin: Origin, archivedPr: bool): bool = all {
    queue' = Map(First -> fresh(origin, archivedPr), Second -> unissued),
    checkpoints' = if (origin == Resume) Set(G1) else Set(),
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
        j.lease == Active,
        nondet op = Set(Start, Publish, Finish, Ask, Fail, ConfirmCancel).oneOf()
        val r = request(issued.get(j.grant).owner, j.grant, op, Original)
        any {
          deliver(r),
          all {
            op == Finish or op == Ask,
            deliver({ ...r, hasPr: true }),
          },
        },
      },
    }
  }

  def owned(w: Worker): Set[Grant] = issued.keys().filter(g => issued.get(g).owner == w)

  // Only batches that revive a lease change the untimed graph. Other answers
  // are checked on the same snapshot by checkOrder and directed runs.
  action renewExpired(w: Worker): bool = {
    val mine = owned(w)
    val expired = jobs.filter(id => queue.get(id).lease == Expired).map(id => queue.get(id).grant)
    all {
      sockets.contains(w),
      mine.intersect(expired) != Set(),
      nondet ids = mine.powerset().oneOf()
      all { ids.intersect(expired) != Set(), renew(w, ids) },
    }
  }

  action step = any {
    socket(A),
    socket(B),
    { nondet g = issued.keys().exclude(checkpoints).oneOf() upload(g) },
    renewExpired(A),
    renewExpired(B),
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
        (j.status == (if (j.work == NoneYet) Queued else Publishing)),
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
      checkpoints.subseteq(issued.keys()),
      j.work != NoneYet implies (j.started.contains(j.work) and checkpoints.contains(j.work)),
      Set(Publishing, Completed, InputRequired).contains(j.status) implies j.work != NoneYet,
      j.status == Publishing implies cancel(j) == j,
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
        (continues(j) and source(id) == reply.execution) implies and {
          j.targetBranch == not(reply.pr),
          reply.pr implies ownsPr(j) and (terminal(j) or admission(TargetPr, Fresh) == PrConflict),
        }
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

  // 1123–1128, 1412–1421. A continuation that begins its own publication
  // still has its original claim. Only the replacement gets a recovery grant.
  def claimScope(g: Grant, a: Allocation, j: Job): bool = {
    val recovering = j.work != NoneYet and j.work != g
    val target = if (recovering) j.work else source(a.job)
    and {
      a.resume == (if (recovering) NoneYet else target),
      a.recover == (if (recovering) target else NoneYet),
      download(a) == target,
      target == NoneYet or checkpoints.contains(target),
      (recovering and j.lease == Active and sockets.contains(a.owner)) implies
        Set(Start, Publish).forall(op => {
          val d = decide(request(a.owner, g, op, Original), false)
          d.answer == BadTerminal and d.renewed and d.job == j
        }),
    }
  }

  def batchScope(w: Worker): bool = {
    val ids = owned(w)
    val b = batch(w, ids, Set())
    if (ids == Set() or not(sockets.contains(w)))
      b.answer == (if (ids == Set()) BadRequest else NotConnected) and b.updated == queue and b.entries.keys() == Set()
    else and {
      b.answer == Ok and b.entries.keys() == ids,
      ids != issued.keys() implies {
        val refused = batch(w, issued.keys(), ids)
        refused.answer == NoSuchExecution and refused.entries.keys() == Set() and refused.updated == queue
      },
      ids.forall(g => {
        val a = issued.get(g)
        val j = queue.get(a.job)
        val entry = b.entries.get(g)
        if (j.grant != g or terminal(j)) entry == { status: Stale, download: NoneYet }
        else and {
          b.updated.get(a.job).lease == Active,
          entry.status == (if (j.status == Cancelling) CancelPending else Ok),
          entry.download == (if (a.resume != NoneYet) a.resume else a.recover),
        }
      }),
      jobs.forall(id => {
        val j = queue.get(id)
        (not(ids.contains(j.grant)) or j.lease != Expired) implies b.updated.get(id) == j
      }),
    }
  }

  // 582–590. Compare refusal precedence and renewal on the same snapshot.
  invariant checkOrder = workers.forall(w => batchScope(w)) and issued.keys().forall(g => {
    val a = issued.get(g)
    val j = queue.get(a.job)
    val other = if (a.owner == A) B else A
    val finish = request(a.owner, g, Finish, Original)
    val wrong = if (sockets.contains(other)) NoSuchExecution else NotConnected
    and {
      noEffect(decide({ ...finish, valid: false }, true), j, BadRequest),
      noEffect(decide({ ...finish, sender: other }, true), j, wrong),
      g == j.grant implies claimScope(g, a, j),
      if (not(sockets.contains(a.owner))) noEffect(decide(finish, true), j, NotConnected)
      else if (g != j.grant or j.lease == Revoked) noEffect(decide(finish, false), j, StaleLease)
      else and {
        if (j.lease == Settled) and {
          noEffect(decide(finish, true), j, Ok),
          noEffect(decide({ ...finish, key: Other }, true), j, BadRequest),
          noEffect(decide({ ...finish, op: Publish }, false), j, StaleLease),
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
  observation cancellingStart = jobs.exists(id => {
    val j = queue.get(id)
    j.status == Cancelling and j.started.contains(j.grant)
  })
  observation answered = queue.get(Second).origin == Reply
  observation resumed = queue.get(Second).origin == Resume
}
