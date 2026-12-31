// docs/design/v0.md 291–328, 591–634, 1050–1209, 1366–1421.
module publication {
  type Worker = A | B
  type Grant = Unassigned | G1 | G2 | G3
  type Lease = Active | Expired | Completed | InputRequired | Failed
  type Bundle = NotStored | Changes | Empty
  type Commit = NoCommit | Base | Draft | External | LaterExternal | C1 | C2 | C3 | M1 | M2 | M3
  type Pr = Missing | DraftPr | Open | Closed
  type Destination = IntendedBase | ExistingBase | WrongBase
  type Message = NoMessage | PublisherMessage | MergeMessage | OutcomeMessage
  type Body = Normal(Message) | Formatted(Message)
  type File = AgentDeletion | ExtraDeletion
  type Session = NotRestored | AnsweredQuestion
  type Failure = RetriesSpent | BaseUnavailable | StorageExhausted | StorageRejected
  type Phase = Idle | Continue | Publisher | Upload | Publish | InspectState
             | Pushing | ResolveConflict | OpenPr | UpdatePr | Finish | Fail(Failure)
  type WorkResult = Clean | Dirty | ExtraDeleted | ToolError | ResumeLimit | BadTrailer | BadMessage
  type StorageResult = Stored | TransferExhausted | StoreReplyLost | StorageError
  type PushResult = PushAck | PushReplyLost | PushError
  type PrResult = PrAck | PrReplyLost | PrError | BadOpen | BadBranch | BadBase | BadDraft | BadBody | BadHead

  // One original commit and a representative unpushed merge per grant.
  type Revision = { id: Commit, ancestors: Set[Commit], trailer: Grant, deleted: Set[File], clean: bool, message: Message }
  type Checkpoint = { work: Grant, bundle: Bundle, base: Commit, revision: Revision }
  type PullRequest = { status: Pr, rightBranch: bool, base: Destination, body: Body, head: Commit }
  type Result = { commit: Commit, pr: PullRequest, message: Message }
  type Forge = { tip: Commit, commits: Commit -> Revision, pr: PullRequest }
  type Job = { grant: Grant, lease: Lease, work: Grant, stored: Checkpoint, result: Result }
  type Local = {
    grant: Grant, work: Grant, phase: Phase, online: bool, retries: int,
    session: Session, base: Commit, bundle: Bundle, revision: Revision, observedTip: Commit, receipt: PullRequest,
  }

  pure val workers = Set(A, B)
  pure val PUBLICATION_RETRIES = 1
  pure val absentRevision: Revision = {
    id: NoCommit, ancestors: Set(), trailer: Unassigned, deleted: Set(), clean: true, message: NoMessage,
  }
  pure val absentCheckpoint: Checkpoint = { work: Unassigned, bundle: NotStored, base: NoCommit, revision: absentRevision }
  pure val absentPr: PullRequest = {
    status: Missing, rightBranch: true, base: IntendedBase, body: Normal(NoMessage), head: NoCommit,
  }
  pure val idle: Local = {
    grant: Unassigned, work: Unassigned, phase: Idle, online: true, retries: 0, session: NotRestored,
    base: NoCommit, bundle: NotStored, revision: absentRevision, observedTip: NoCommit, receipt: absentPr,
  }

  var job: Job
  var locals: Worker -> Local
  var forge: Forge
  var question: Commit
  var needsInput: bool

  val desiredPr = if (needsInput) DraftPr else Open
  val targetPr = question == Draft
  val durable = job.work != Unassigned
  val settled = Set(Completed, InputRequired, Failed).contains(job.lease)

  pure def canRetry(count: int, limit: int): bool = count < limit
  pure def success(l: Local, phase: Phase): Local = { ...l, phase: phase, retries: 0 }
  pure def retry(l: Local, phase: Phase, reason: Failure): Local =
    if (canRetry(l.retries, PUBLICATION_RETRIES)) { ...l, phase: phase, retries: l.retries + 1 }
    else { ...l, phase: Fail(reason) }
  pure def failing(l: Local): bool = match l.phase {
    | Fail(_) => true
    | _ => false
  }
  pure def refusedPush(l: Local, limit: int): Local =
    if (canRetry(l.retries, limit)) { ...l, phase: ResolveConflict }
    else { ...l, phase: Fail(RetriesSpent) }

  pure def originalFor(g: Grant): Commit = if (g == G1) C1 else if (g == G2) C2 else C3
  pure def mergeFor(g: Grant): Commit = if (g == G1) M1 else if (g == G2) M2 else M3
  pure def lineage(f: Forge, tip: Commit): Set[Commit] =
    if (tip == NoCommit) Set() else f.commits.get(tip).ancestors.union(Set(tip))
  pure def history(f: Forge): Set[Commit] =
    if (f.tip == NoCommit) Set(Base) else lineage(f, f.tip)

  // Newest means not an ancestor of another matching revision, not highest grant or branch tip.
  pure def findPush(f: Forge, work: Grant): Commit = {
    val matches = lineage(f, f.tip).filter(c => f.commits.get(c).trailer == work)
    matches.filter(c => not(matches.exists(d => f.commits.get(d).ancestors.contains(c))))
      .fold(NoCommit, (previous, c) => if (previous == NoCommit) c else previous)
  }

  pure def advance(f: Forge, r: Revision): Forge = {
    ...f, tip: r.id, commits: f.commits.put(r.id, r),
    pr: if (f.pr.status == Missing) f.pr else { ...f.pr, head: r.id },
  }

  pure def openPr(p: PullRequest): bool = Set(Open, DraftPr).contains(p.status)

  // Formatted represents equivalent text after line ending and trailing-whitespace normalization.
  pure def normalized(body: Body): Message = match body {
    | Normal(message) => message
    | Formatted(message) => message
  }

  pure def validPr(f: Forge, p: PullRequest, target: bool, desired: Pr, message: Message, commit: Commit): bool =
    openPr(p) and p.rightBranch and (target or p.base == IntendedBase)
      and p.status == desired and normalized(p.body) == message
      and lineage(f, p.head).contains(commit)

  def prPhase(f: Forge): Phase = if (not(targetPr) and not(openPr(f.pr))) OpenPr else UpdatePr
  def afterEmpty(l: Local): Local = success(l, if (targetPr) UpdatePr else Finish)

  action install(w: Worker, l: Local, j: Job, f: Forge): bool = all {
    locals' = locals.set(w, l),
    job' = j,
    forge' = f,
    question' = question,
    needsInput' = needsInput,
  }

  pure def assigned(j: Job): Local = {
    ...idle, grant: j.grant, work: if (j.work == Unassigned) j.grant else j.work,
    phase: if (j.work == Unassigned) Continue else InspectState,
  }

  action claim(w: Worker, delivered: bool): bool = {
    val granted = {
      ...job, grant: if (job.grant == G1) G2 else G3, lease: Active,
      stored: if (durable) job.stored else absentCheckpoint,
    }
    all {
      locals.get(w).phase == Idle,
      job.lease == Expired,
      job.grant != G3,
      install(w, if (delivered) assigned(granted) else idle, granted, forge),
    }
  }

  action renew(w: Worker): bool = {
    val l = locals.get(w)
    val held = l.grant == job.grant and not(settled)
    all {
      l.phase != Idle,
      install(w, if (held) { ...l, online: true } else idle, if (held) { ...job, lease: Active } else job, forge),
    }
  }

  // 1412–1416. Resume at the question commit and restore its session; never apply the asking bundle.
  action resumeWork(w: Worker, bundle: Bundle): bool = {
    val l = locals.get(w)
    val resumed = { ...l, session: AnsweredQuestion, base: question, bundle: bundle }
    all {
      l.phase == Continue,
      l.online,
      bundle != NotStored,
      install(w, if (bundle == Changes) success(resumed, Publisher)
        else success({ ...resumed, revision: { ...absentRevision, message: OutcomeMessage } }, Upload), job, forge),
    }
  }

  action resumeDownloadFailed(w: Worker): bool = {
    val l = locals.get(w)
    all {
      l.phase == Continue,
      l.online,
      install(w, { ...l, phase: Fail(StorageRejected) }, job, forge),
    }
  }

  pure def readyRevision(r: Revision, work: Grant): bool =
    r.clean and r.deleted == Set(AgentDeletion) and r.trailer == work and r.message != NoMessage

  // 1062–1068, 1185–1201. Resolve against fetched history without changing the stored bundle.
  action compose(w: Worker, result: WorkResult): bool = {
    val l = locals.get(w)
    val merging = l.phase == ResolveConflict
    val r = {
      id: if (merging) mergeFor(l.grant) else originalFor(l.work),
      ancestors: if (merging) history(forge).union(Set(job.stored.revision.id)) else Set(l.base),
      trailer: if (result != BadTrailer) l.work else if (l.work == l.grant) Unassigned else l.grant,
      message: if (result == BadMessage) NoMessage else if (merging) MergeMessage else PublisherMessage,
      deleted: if (result == ExtraDeleted) Set(AgentDeletion, ExtraDeletion) else Set(AgentDeletion),
      clean: result != Dirty,
    }
    val valid = readyRevision(r, l.work) and result != ToolError and result != ResumeLimit
    all {
      l.online,
      l.phase == Publisher or merging,
      install(w, if (valid) success({ ...l, revision: r }, if (merging) Pushing else Upload)
        else retry(l, l.phase, RetriesSpent), job, forge),
    }
  }

  pure def storageRetry(l: Local, result: StorageResult): Local =
    if (result == StorageError) { ...l, phase: Fail(StorageRejected) }
    else retry(l, l.phase, StorageExhausted)

  // 591–621. Transfer changes only storage; a lost acknowledgment can leave bytes stored.
  action upload(w: Worker, result: StorageResult): bool = {
    val l = locals.get(w)
    val write = Set(Stored, StoreReplyLost).contains(result) and l.grant == job.grant
      and job.stored.bundle == NotStored and not(durable)
    val checkpoint = { work: l.work, bundle: l.bundle, base: l.base, revision: l.revision }
    all {
      l.phase == Upload,
      l.online,
      install(w, if (result == Stored) { ...l, phase: Publish } else storageRetry(l, result),
        if (write) { ...job, stored: checkpoint } else job, forge),
    }
  }

  // 494–506, 543–570, 594–608, 625–634. These are the only publication calls to the control plane.
  action control(w: Worker, delivered: bool): bool = {
    val l = locals.get(w)
    val publishing = l.phase == Publish
    val stale = l.grant != job.grant or settled
    val accepted = not(stale) and job.lease == Active
    val present = job.stored.work == l.grant and job.stored.bundle != NotStored
    val updated = if (not(accepted)) job
      else if (publishing and present) { ...job, work: l.work }
      else if (failing(l)) { ...job, lease: Failed }
      else if (l.phase == Finish and durable) {
        ...job, lease: if (needsInput) InputRequired else Completed,
        result: { commit: l.revision.id, pr: l.receipt, message: l.revision.message },
      } else job
    val response = if (not(delivered)) { ...l, online: false }
      else if (stale) idle
      else if (not(accepted)) { ...l, online: false }
      else if (publishing and present) {
        if (l.bundle == Empty) afterEmpty(l) else success(l, Pushing)
      } else idle
    all {
      l.online,
      publishing or l.phase == Finish or failing(l),
      install(w, response, updated, forge),
    }
  }

  // 1123–1147. A trailer beats bundle import, including when the prerequisite base is unavailable.
  action inspect(w: Worker, result: StorageResult, baseAvailable: bool): bool = {
    val l = locals.get(w)
    val c = job.stored
    val found = findPush(forge, l.work)
    val restored = { ...l, base: c.base, bundle: c.bundle }
    val nextLocal = if (result != Stored) storageRetry(l, result)
      else if (found != NoCommit) {
        val r = forge.commits.get(found)
        val recoveredWork = { ...restored, revision: r, observedTip: forge.tip }
        if (validPr(forge, forge.pr, targetPr, desiredPr, r.message, found))
          success({ ...recoveredWork, receipt: forge.pr }, Finish)
        else success(recoveredWork, prPhase(forge))
      } else if (c.bundle == Empty) afterEmpty({ ...restored, revision: c.revision })
      else if (not(baseAvailable)) { ...l, phase: Fail(BaseUnavailable) }
      else success({ ...restored, revision: c.revision }, Pushing)
    all {
      l.phase == InspectState,
      l.online,
      install(w, nextLocal, job, forge),
    }
  }

  // 1180–1187. A refusal sends the worker to conflict resolution without spending or resetting a retry.
  action push(w: Worker, result: PushResult): bool = {
    val l = locals.get(w)
    val r = l.revision
    // 1086–1094, 1130–1135. An intervening push can already include this revision.
    val remote = history(forge)
    val present = remote.contains(r.id)
    val conflict = not(remote.subseteq(r.ancestors))
    val original = job.stored.revision
    val withOriginal = if (r.ancestors.contains(original.id))
      { ...forge, commits: forge.commits.put(original.id, original) } else forge
    val pushed = if (present or conflict or result == PushError) forge else advance(withOriginal, r)
    val acknowledged = if (result == PushError) retry(l, Pushing, RetriesSpent)
      else if (present or not(conflict)) {
        if (result == PushAck) success(l, prPhase(pushed)) else retry(l, Pushing, RetriesSpent)
      } else refusedPush(l, PUBLICATION_RETRIES)
    all {
      l.phase == Pushing,
      l.online,
      install(w, acknowledged, job, pushed),
    }
  }

  pure def returnedPr(p: PullRequest, result: PrResult): PullRequest = match result {
    | BadOpen => { ...p, status: Closed }
    | BadBranch => { ...p, rightBranch: false }
    | BadBase => { ...p, base: WrongBase }
    | BadDraft => { ...p, status: if (p.status == Open) DraftPr else Open }
    | BadBody => { ...p, body: Normal(NoMessage) }
    | BadHead => { ...p, head: NoCommit }
    | _ => p
  }

  // 1096–1116, 1189–1191. Inspecting an already-open PR is part of the same attempt.
  action pr(w: Worker, result: PrResult): bool = {
    val l = locals.get(w)
    val allowed = if (l.phase == OpenPr) not(targetPr) and not(openPr(forge.pr)) else openPr(forge.pr)
    val alreadyOpen = l.phase == OpenPr and not(targetPr) and openPr(forge.pr)
      and result != PrError and result != PrReplyLost
    val changed = {
      ...forge.pr, status: desiredPr, body: Formatted(l.revision.message),
      head: forge.tip, base: if (l.phase == OpenPr) IntendedBase else forge.pr.base,
    }
    val wrote = allowed and result != PrError
    val receipt = returnedPr(changed, result)
    val commit = if (l.revision.id == NoCommit) l.base else l.revision.id
    val valid = wrote and result != PrReplyLost and validPr(forge, receipt, targetPr, desiredPr, l.revision.message, commit)
    val response = if (valid) success({ ...l, receipt: receipt }, Finish)
      else if (alreadyOpen) { ...l, phase: UpdatePr }
      else if (result == PrReplyLost) retry(l, l.phase, RetriesSpent)
      else retry(l, if (wrote) UpdatePr else prPhase(forge), RetriesSpent)
    all {
      l.online,
      Set(OpenPr, UpdatePr).contains(l.phase),
      install(w, response, job, if (wrote) { ...forge, pr: changed } else forge),
    }
  }

  action workerStep(w: Worker): bool = {
    val l = locals.get(w)
    any {
      renew(w),
      all { l.phase != Idle, l.online, install(w, { ...l, online: false }, job, forge) },
      {
        nondet delivered = Bool.oneOf()
        any { claim(w, delivered), control(w, delivered) }
      },
      { nondet bundle = Set(Changes, Empty).oneOf() resumeWork(w, bundle) },
      resumeDownloadFailed(w),
      {
        nondet work = Set(Clean, Dirty, ExtraDeleted, ToolError, ResumeLimit, BadTrailer, BadMessage).oneOf()
        compose(w, work)
      },
      {
        nondet result = Set(Stored, TransferExhausted, StoreReplyLost, StorageError).oneOf()
        any {
          upload(w, result),
          { nondet baseAvailable = Bool.oneOf() inspect(w, result, baseAvailable) },
        }
      },
      { nondet result = Set(PushAck, PushReplyLost, PushError).oneOf() push(w, result) },
      {
        nondet result = Set(PrAck, PrReplyLost, PrError, BadOpen, BadBranch, BadBase, BadDraft, BadBody, BadHead).oneOf()
        pr(w, result)
      },
    }
  }

  action begin(base: Commit, input: bool): bool = {
    val first = {
      grant: G1, lease: Active, work: Unassigned, stored: absentCheckpoint,
      result: { commit: NoCommit, pr: absentPr, message: NoMessage },
    }
    all {
      question' = base,
      needsInput' = input,
      job' = first,
      locals' = Map(A -> assigned(first), B -> idle),
      forge' = {
        tip: if (base == Draft) Draft else NoCommit,
        commits: Map(base -> { ...absentRevision, id: base }),
        pr: if (base == Draft) { ...absentPr, status: DraftPr, base: ExistingBase, head: Draft } else absentPr,
      },
    }
  }

  action init = {
    nondet base = Set(Base, Draft).oneOf()
    nondet input = Bool.oneOf()
    begin(base, input)
  }

  action expire = all {
    job.lease == Active,
    install(A, locals.get(A), { ...job, lease: Expired }, forge),
  }

  // Bound operator history to one competing push and one later advancement after a merge.
  action externalPush = {
    val first = not(forge.commits.keys().contains(External))
    val id = if (first) External else LaterExternal
    all {
      first or (Set(M1, M2, M3).contains(forge.tip) and not(forge.commits.keys().contains(LaterExternal))),
      install(A, locals.get(A), job, advance(forge, { ...absentRevision, id: id, ancestors: history(forge) })),
    }
  }

  action closePr = all {
    openPr(forge.pr),
    install(A, locals.get(A), job, { ...forge, pr: { ...forge.pr, status: Closed } }),
  }

  action step = any { workerStep(A), workerStep(B), expire, externalPush, closePr }

  invariant preservedHistory = forge.commits.keys() == history(forge)
  invariant safeDeletions = forge.commits.keys().forall(c => {
    val r = forge.commits.get(c)
    r.trailer != Unassigned implies r.deleted == Set(AgentDeletion)
  })

  // Check the settlement receipt, not the possibly changed live PR.
  def settlementPr(commit: Commit): bool = {
    val p = job.result.pr
    and {
      p.status == (if (job.lease == InputRequired) DraftPr else Open),
      p.rightBranch,
      targetPr or p.base == IntendedBase,
      normalized(p.body) == job.result.message,
      p.head != NoCommit,
      p.head == commit or forge.commits.get(p.head).ancestors.contains(commit),
    }
  }

  val publicationPhases = Set(Pushing, ResolveConflict, OpenPr, UpdatePr, Finish)
  invariant evidence = and {
    durable implies and {
      job.stored.work == job.work,
      job.stored.bundle != NotStored,
      job.stored.base == question,
      job.stored.bundle == Changes implies and {
        job.stored.revision.id == originalFor(job.work),
        job.stored.revision.trailer == job.work,
        job.stored.revision.clean,
        job.stored.revision.deleted == Set(AgentDeletion),
        job.stored.revision.message == PublisherMessage,
      },
      job.stored.bundle == Empty implies job.stored.revision.id == NoCommit,
    },
    forge.commits.keys().forall(c => {
      val r = forge.commits.get(c)
      r.trailer != Unassigned implies (durable and r.trailer == job.work and r.clean and r.message != NoMessage)
    }),
    workers.forall(w => {
      val l = locals.get(w)
      val r = l.revision
      val inspected = lineage(forge, l.observedTip)
      and {
        publicationPhases.contains(l.phase) implies durable and l.work == job.work and l.bundle == job.stored.bundle,
        l.phase == Pushing implies and {
          r.clean, r.deleted == Set(AgentDeletion), r.trailer == job.work,
          if (r.id == originalFor(job.work)) r == job.stored.revision
          else r.id == mergeFor(l.grant) and r.message == MergeMessage and r.ancestors.contains(job.stored.revision.id),
        },
        l.observedTip != NoCommit implies and {
          inspected.contains(r.id) and r.trailer == job.work,
          inspected.forall(c => {
            val other = forge.commits.get(c)
            other.trailer == job.work implies (c == r.id or r.ancestors.contains(c))
          }),
        },
        l.phase == Finish implies
          if (r.id != NoCommit or targetPr)
            validPr(forge, l.receipt, targetPr, desiredPr, r.message, if (r.id == NoCommit) l.base else r.id)
          else l.receipt.status == Missing,
      }
    }),
    (job.lease == Completed or job.lease == InputRequired) implies and {
      durable,
      (job.lease == InputRequired) == needsInput,
      if (job.stored.bundle == Changes) and {
        history(forge).contains(job.result.commit),
        forge.commits.get(job.result.commit).message == job.result.message,
        forge.commits.get(job.result.commit).trailer == job.work,
        settlementPr(job.result.commit),
      } else and {
        job.result.commit == NoCommit,
        job.result.message == OutcomeMessage,
        if (targetPr) settlementPr(question)
        else job.result.pr.status == Missing,
      },
    },
  }

  invariant continuation = workers.forall(w => {
    val l = locals.get(w)
    and {
      (l.grant == l.work and Set(Publisher, Upload, Publish).contains(l.phase)) implies and {
        l.session == AnsweredQuestion, l.base == question, targetPr implies forge.pr.status != Missing,
      },
      (l.grant != l.work) implies l.session == NotRestored,
    }
  })

  invariant retryBound = workers.forall(w => locals.get(w).retries <= PUBLICATION_RETRIES)

  observation pushedStage = durable and lineage(forge, forge.tip).exists(c => forge.commits.get(c).trailer == job.work)
  observation takeover = durable and job.grant != job.work
  observation twice = job.grant == G3 and job.work == G1
  observation competing = workers.exists(w => {
    val l = locals.get(w)
    l.phase == Pushing and not(history(forge).contains(l.revision.id)) and not(history(forge).subseteq(l.revision.ancestors))
  })
  observation collision = workers.exists(w => locals.get(w).phase == OpenPr and openPr(forge.pr))
  observation recovered = workers.exists(w => locals.get(w).observedTip != NoCommit)
  observation exhausted = workers.exists(w => locals.get(w).phase == Fail(RetriesSpent))
  observation baseUnavailable = workers.exists(w => locals.get(w).phase == Fail(BaseUnavailable))
  observation storageExhausted = workers.exists(w => locals.get(w).phase == Fail(StorageExhausted))
  observation finished = job.lease == Completed
}
