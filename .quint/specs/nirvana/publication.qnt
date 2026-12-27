// docs/design/v0.md 1035–1139, 1291–1345. One archived question and its live reply.
module publication {
  type Worker = A | B
  type Grant = Unassigned | G1 | G2 | G3
  type Lease = Active | Expired | Completed | InputRequired | Failed
  type Stage = BeforePublication | Publishing | CheckpointUploaded | BranchPushed | PrCreated
  type Diff = NotStored | Changes | Omitted | Empty
  type Commit = Base | Draft | External | C1 | C2 | C3
  type Pr = Missing | DraftPr | Open | Closed
  type File = AgentDeletion | ExtraDeletion
  type Session = NotRestored | AnsweredQuestion
  type Phase = Idle | Continue | Begin | Upload | InspectCheckpoint | Restore
             | InspectBranch | InspectPr | Publisher | Merge | Pushing | CheckPush | ReportPush
             | ReadPr | OpenPr | UpdatePr | VerifyPr | ReportPr | Finish | Fail

  // The grant holding the lease can change without changing the work trailer.
  type Checkpoint = { execution: Grant, diff: Diff }
  type Job = {
    grant: Grant, lease: Lease, work: Grant, stage: Stage, checkpoint: Checkpoint, commit: Commit,
  }
  type Local = {
    grant: Grant, work: Grant, phase: Phase, online: bool, retries: int,
    session: Session, base: Commit, parents: Set[Commit], commit: Commit,
    deletions: Set[File], pending: Diff,
  }
  type Revision = { ancestors: Set[Commit], trailer: Grant, deleted: Set[File] }
  type Forge = { tip: Commit, commits: Commit -> Revision, pr: Pr }

  pure val workers = Set(A, B)
  pure val PUBLICATION_RETRIES = 1
  pure val absentCheckpoint: Checkpoint = { execution: Unassigned, diff: NotStored }
  pure val idle: Local = {
    grant: Unassigned, work: Unassigned, phase: Idle, online: true, retries: 0,
    session: NotRestored, base: Base, parents: Set(), commit: Base, deletions: Set(), pending: NotStored,
  }

  pure def canRetry(count: int, limit: int): bool = count < limit

  pure def success(l: Local, phase: Phase): Local = { ...l, phase: phase, retries: 0 }

  pure def retry(l: Local, phase: Phase): Local =
    if (canRetry(l.retries, PUBLICATION_RETRIES)) { ...l, phase: phase, retries: l.retries + 1 }
    else { ...l, phase: Fail }

  // 1064–1073. One successful push per execution. Commit identities are fresh
  // at the forge, while the trailer always names the original work.
  pure def commitFor(g: Grant): Commit = if (g == G1) C1 else if (g == G2) C2 else C3

  pure def history(f: Forge): Set[Commit] = f.commits.get(f.tip).ancestors.union(Set(f.tip))

  pure def pushCommit(f: Forge, id: Commit, parents: Set[Commit], work: Grant, deleted: Set[File]): Forge = {
    val revision = { ancestors: parents, trailer: work, deleted: deleted }
    { ...f, tip: id, commits: f.commits.put(id, revision) }
  }

  pure def findPush(f: Forge, work: Grant): Commit = {
    val matches = history(f).filter(c => f.commits.get(c).trailer == work)
    if (matches.contains(C3)) C3 else if (matches.contains(C2)) C2
    else if (matches.contains(C1)) C1 else Base
  }

  var job: Job
  var locals: Worker -> Local
  var forge: Forge
  var question: Commit
  // Both outcomes are explored; recovery retains the work's publication intent.
  var needsInput: bool

  val desiredPr = if (needsInput) DraftPr else Open

  // 1075–1091. Only a stored checkpoint makes a claim a publication takeover.
  pure def assigned(j: Job): Local = {
    val phase = match j.stage {
      | CheckpointUploaded => InspectCheckpoint
      | BranchPushed => InspectBranch
      | PrCreated => InspectPr
      | _ => Continue
    }
    { ...idle, grant: j.grant, work: j.work, phase: phase, commit: j.commit }
  }

  action install(w: Worker, l: Local, j: Job, f: Forge): bool = all {
    locals' = locals.set(w, l),
    job' = j,
    forge' = f,
    question' = question,
    needsInput' = needsInput,
  }

  action claim(w: Worker, delivered: bool): bool = {
    val g = if (job.grant == G1) G2 else G3
    val granted = {
      ...job, grant: g, lease: Active,
      work: if (job.stage == BeforePublication) Unassigned else job.work,
    }
    all {
      locals.get(w).phase == Idle,
      job.lease == Expired,
      job.grant != G3,
      install(w, if (delivered) assigned(granted) else idle, granted, forge),
    }
  }

  // 343, 810–812. Begin records the work, so its holder can still revive an
  // expired publication that nobody else has claimed.
  pure def revive(j: Job): Job = {
    ...j, lease: Active,
    stage: if (j.stage == BeforePublication and j.work == j.grant) Publishing else j.stage,
  }

  // 802–837. Losing a call or its reply leaves the local operation pending.
  // Nothing here informs a displaced publisher until its own request arrives.
  action renew(w: Worker): bool = {
    val l = locals.get(w)
    val held = l.grant == job.grant and (job.lease == Active or job.lease == Expired)
    all {
      l.phase != Idle,
      install(w, if (held) { ...l, online: true } else idle,
        if (held) revive(job) else job, forge),
    }
  }

  pure def noPush(target: Commit): Phase = if (target == Draft) ReadPr else Finish

  // 1087–1091, 1335–1343. A continuation uses the asking session and commit,
  // never its old diff. A takeover that finds neither a push nor a diff fails.
  def accept(j: Job, l: Local, diff: Diff): Job = match l.phase {
    | Begin => { ...j, work: l.grant, stage: Publishing }
    | Upload => if (j.stage != Publishing) j else {
        ...j, stage: CheckpointUploaded, checkpoint: { execution: l.grant, diff: diff },
      }
    | ReportPush => { ...j, stage: BranchPushed, commit: l.commit }
    | ReportPr => { ...j, stage: PrCreated }
    | Finish => { ...j, lease: if (needsInput) InputRequired else Completed }
    | Fail => { ...j, lease: Failed }
    | _ => j
  }

  pure def acknowledge(l: Local, diff: Diff, target: Commit): Local = match l.phase {
    | Continue => { ...l, phase: Begin, work: l.grant, session: AnsweredQuestion, base: target }
    | Begin => { ...l, phase: Upload }
    | Upload => success(l, if (diff == Empty) noPush(target) else Publisher)
    | Restore =>
        if (diff == NotStored or diff == Omitted) { ...l, phase: Fail }
        else if (diff == Empty) { ...l, phase: noPush(target) }
        else { ...l, phase: Publisher, base: target }
    | ReportPush => success(l, ReadPr)
    | ReportPr => success(l, Finish)
    | _ => idle
  }

  action report(w: Worker, diff: Diff, absent: bool, delivered: bool): bool = {
    val l = locals.get(w)
    val stale = job.grant != l.grant or Set(Completed, InputRequired, Failed).contains(job.lease)
    val accepted = not(stale) and job.lease == Active
    val payload = if (l.pending == NotStored) diff else l.pending
    val updated = if (accepted) accept(job, l, payload) else job
    // A read can explicitly report absence. A lost answer is not absence.
    val received = if (l.phase != Restore) payload else if (absent) NotStored else job.checkpoint.diff
    val response = if (not(delivered)) { ...l, online: false, pending: payload }
                   else if (stale) idle
                   else if (not(accepted)) { ...l, online: false }
                   else acknowledge({ ...l, pending: NotStored }, received, question)
    all {
      l.online,
      l.phase != Upload or payload != NotStored,
      Set(Continue, Begin, Upload, Restore, ReportPush, ReportPr, Finish, Fail).contains(l.phase),
      install(w, response, updated, forge),
    }
  }

  // 1083–1089, 1105–1111. An external tip is not a work trailer.
  pure def inspect(l: Local, f: Forge): Local = {
    val found = findPush(f, l.work)
    if (l.phase == InspectPr) success(l, Finish)
    else if (l.phase == InspectBranch) success(l, ReadPr)
    else if (found != Base) { ...l, phase: ReportPush, commit: found }
    else if (l.phase == CheckPush) { ...l, phase: Merge }
    else { ...l, phase: Restore }
  }

  // 1049–1059, 1113–1119. A fetched competitor becomes a parent only after
  // merging. The allowed agent deletion must survive; a new one is refused.
  pure def compose(l: Local, f: Forge, deleted: Set[File]): Local =
    if (deleted != Set(AgentDeletion)) retry(l, l.phase)
    else { ...l, phase: Pushing, parents: history(f), deletions: deleted, retries: 0 }

  action push(w: Worker, delivered: bool): bool = {
    val l = locals.get(w)
    val id = commitFor(l.grant)
    val conflict = l.parents != history(forge)
    val pushed = if (conflict) forge else pushCommit(forge, id, l.parents, l.work, l.deletions)
    val cleared = { ...l, parents: Set(), deletions: Set() }
    val response =
      if (not(delivered)) retry(cleared, CheckPush)
      else if (conflict) retry(cleared, Merge)
      else { ...cleared, phase: ReportPush, commit: id, retries: 0 }
    all {
      l.phase == Pushing,
      l.online,
      install(w, response, job, pushed),
    }
  }

  // 1071–1073, 1121–1136. Read and open are separate: two workers can both
  // observe a missing PR. The loser re-reads instead of creating a second PR.
  def prResponse(l: Local, f: Forge, delivered: bool): Local = {
    val verified = l.commit == Base or history(f).contains(l.commit)
    if (not(delivered) or f.pr == Closed) retry(l, ReadPr)
    else match l.phase {
      | ReadPr => { ...l, phase: if (f.pr == Missing) OpenPr else UpdatePr }
      | OpenPr => if (f.pr != Missing) retry(l, ReadPr) else success(l, VerifyPr)
      | UpdatePr => success(l, VerifyPr)
      | _ => if (f.pr != desiredPr or not(verified)) retry(l, ReadPr)
             else success(l, if (l.commit == Base) Finish else ReportPr)
    }
  }

  action pr(w: Worker, delivered: bool): bool = {
    val l = locals.get(w)
    val create = l.phase == OpenPr and forge.pr == Missing
    val update = l.phase == UpdatePr and (forge.pr == DraftPr or forge.pr == Open)
    all {
      l.online,
      Set(ReadPr, OpenPr, UpdatePr, VerifyPr).contains(l.phase),
      install(w, prResponse(l, forge, delivered), job, if (create or update) { ...forge, pr: desiredPr } else forge),
    }
  }

  action workerStep(w: Worker): bool = {
    val l = locals.get(w)
    any {
      renew(w),
      all {
        l.phase != Idle,
        l.online,
        install(w, { ...l, online: false }, job, forge),
      },
      {
        nondet received = Bool.oneOf()
        any {
          claim(w, received),
          push(w, received),
          pr(w, received),
          {
            val upload = l.phase == Upload and l.pending == NotStored
            nondet diff = (if (upload) Set(Changes, Empty, Omitted) else Set(NotStored)).oneOf()
            nondet absent = (if (l.phase == Restore) Bool else Set(false)).oneOf()
            report(w, diff, absent, received)
          },
        }
      },
      all {
        l.online,
        Set(InspectCheckpoint, InspectBranch, InspectPr, CheckPush).contains(l.phase),
        install(w, inspect(l, forge), job, forge),
      },
      all {
        l.phase == Publisher or l.phase == Merge,
        l.online,
        any {
          install(w, compose(l, forge, Set(AgentDeletion)), job, forge),
          install(w, compose(l, forge, Set(AgentDeletion, ExtraDeletion)), job, forge),
        },
      },
      all {
        l.phase == Pushing,
        l.online,
        install(w, retry(l, Pushing), job, forge),
      },
    }
  }

  action begin(base: Commit, input: bool): bool = {
    val first = {
      grant: G1, lease: Active, work: Unassigned,
      stage: BeforePublication, checkpoint: absentCheckpoint, commit: Base,
    }
    val root = { ancestors: Set(), trailer: Unassigned, deleted: Set() }
    all {
      question' = base,
      needsInput' = input,
      job' = first,
      locals' = Map(A -> assigned(first), B -> idle),
      forge' = { tip: base, commits: Map(base -> root), pr: if (base == Draft) DraftPr else Missing },
    }
  }

  action init = {
    nondet base = Set(Base, Draft).oneOf()
    nondet input = Bool.oneOf()
    begin(base, input)
  }

  // 1075–1078. Without a checkpoint, expiry leaves no publication to take over.
  action expire = all {
    job.lease == Active,
    job' = { ...job, lease: Expired, stage: if (job.stage == Publishing) BeforePublication else job.stage },
    locals' = locals,
    question' = question,
    forge' = forge,
    needsInput' = needsInput,
  }

  action externalPush = all {
    not(forge.commits.keys().contains(External)),
    forge' = pushCommit(forge, External, history(forge), Unassigned, Set()),
    job' = job,
    locals' = locals,
    question' = question,
    needsInput' = needsInput,
  }

  action closePr = all {
    forge.pr == Open or forge.pr == DraftPr,
    forge' = { ...forge, pr: Closed },
    job' = job,
    locals' = locals,
    question' = question,
    needsInput' = needsInput,
  }

  action step = any {
    workerStep(A),
    workerStep(B),
    expire,
    externalPush,
    closePr,
  }

  invariant preservedHistory = forge.commits.keys() == history(forge)

  invariant safeDeletions = forge.commits.keys().forall(c => {
    val revision = forge.commits.get(c)
    revision.trailer != Unassigned implies revision.deleted == Set(AgentDeletion)
  })

  observation pushedStage = job.stage == BranchPushed or job.stage == PrCreated
  invariant evidence = and {
    (job.stage == BeforePublication and job.lease == Active) implies job.work == Unassigned,
    job.stage == Publishing implies (job.lease == Active and job.work == job.grant),
    pushedStage implies history(forge).contains(job.commit) and forge.commits.get(job.commit).trailer == job.work,
    job.stage == PrCreated implies (forge.pr == Closed or forge.pr == desiredPr),
    (pushedStage or job.stage == CheckpointUploaded) implies and {
      job.checkpoint.execution == job.work,
      job.checkpoint.diff != NotStored,
    },
    (job.lease == Completed or job.lease == InputRequired) implies and {
      job.stage == PrCreated or (job.stage == CheckpointUploaded and job.checkpoint.diff == Empty),
      (job.lease == InputRequired) == needsInput,
    },
  }

  invariant continuation = workers.forall(w => {
    val l = locals.get(w)
    l.phase == Begin implies and {
      l.session == AnsweredQuestion,
      l.base == question,
      question == Draft implies forge.pr != Missing,
    }
  })

  invariant retryBound = workers.forall(w => locals.get(w).retries <= PUBLICATION_RETRIES)

  observation takeover = job.grant != job.work and job.stage != BeforePublication
  observation twice = job.grant == G3 and job.work == G1 and job.stage != BeforePublication
  observation competing = workers.exists(w => locals.get(w).phase == Pushing and locals.get(w).parents != history(forge))
  observation collision = workers.exists(w => locals.get(w).phase == OpenPr and forge.pr == Open)
  observation recovered = workers.exists(w => locals.get(w).phase == ReportPush and locals.get(w).work != locals.get(w).grant)
  observation exhausted = workers.exists(w => locals.get(w).phase == Fail and locals.get(w).retries == PUBLICATION_RETRIES)
  observation unrecoverable = workers.exists(w => locals.get(w).phase == Fail and locals.get(w).retries == 0)
  observation finished = job.lease == Completed
}
