module publication_test {
  import publication.* from "./publication"

  val a = locals.get(A)
  val b = locals.get(B)

  action send(w: Worker): bool = report(w, NotStored, false, true)

  // Choose the inspection and composition alternatives of workerStep explicitly.
  action inspectForge(w: Worker): bool = {
    val l = locals.get(w)
    all {
      l.online,
      Set(InspectCheckpoint, InspectBranch, InspectPr, CheckPush).contains(l.phase),
      install(w, inspect(l, forge), job, forge),
    }
  }

  action build(w: Worker, deleted: Set[File]): bool = {
    val l = locals.get(w)
    all {
      l.online,
      l.phase == Publisher or l.phase == Merge,
      install(w, compose(l, forge, deleted), job, forge),
    }
  }

  run uploading = begin(Base, false)
    .then(send(A))
    .expect(a.session == AnsweredQuestion and a.base == Base)
    .then(send(A))
    .expect(a.phase == Upload and job.stage == Publishing)

  run checkpointed = uploading.then(report(A, Changes, false, true))
  run prepared = checkpointed.then(build(A, Set(AgentDeletion)))
  run pushed = prepared.then(push(A, true)).then(send(A))
    .expect(pushedStage and job.stage == BranchPushed and job.commit == C1)

  run readyToOpen = pushed.then(pr(A, true)).expect(a.phase == OpenPr)

  run normalPublicationTest = readyToOpen
    .then(pr(A, true))
    .expect(forge.pr == Open and a.phase == VerifyPr)
    .then(pr(A, true))
    .then(send(A))
    .expect(job.stage == PrCreated and job.lease == Active)
    .then(send(A))
    .expect(finished and forge.commits.get(C1).trailer == G1)

  run uncheckpointedExpiryTest = uploading
    .then(expire)
    .expect(job.stage == BeforePublication)
    .then(claim(B, true))
    .expect(b.phase == Continue and job.work == Unassigned and not(takeover))
    .then(send(B))
    .expect(b.phase == Begin and b.session == AnsweredQuestion)
    .then(send(B))
    .then(report(B, Changes, false, true))
    .expect(job.stage == CheckpointUploaded and job.work == G2 and job.checkpoint.execution == G2)

  // Renewal restores publication only if the holder had begun it.
  run revivePublicationTest = begin(Base, false)
    .then(send(A))
    .then(expire)
    .then(renew(A))
    .expect(job.stage == BeforePublication and job.lease == Active)
    .then(send(A))
    .then(expire)
    .expect(job.stage == BeforePublication)
    .then(renew(A))
    .expect(job.stage == Publishing)
    .then(report(A, Changes, false, true))
    .expect(job.stage == CheckpointUploaded and job.checkpoint.execution == G1)

  run restoring = checkpointed
    .then(expire)
    .then(claim(B, true))
    .expect(takeover and b.phase == InspectCheckpoint)
    .then(inspectForge(B))
    .expect(b.phase == Restore)

  run missingCheckpointTest = restoring
    .then(report(B, NotStored, true, true))
    .expect(unrecoverable)
    .then(send(B))
    .expect(job.lease == Failed and forge.tip == Base)

  run lostReadIsNotAbsenceTest = restoring
    .then(report(B, NotStored, true, false))
    .expect(b.phase == Restore and not(b.online))
    .then(renew(B))
    .then(send(B))
    .expect(b.phase == Publisher and b.work == G1 and b.base == Base)

  run omittedDiffTest = uploading
    .then(report(A, Omitted, false, true))
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .then(send(B))
    .expect(unrecoverable)
    .then(send(B))
    .expect(job.lease == Failed and forge.tip == Base and forge.pr == Missing)

  run omittedDiffAfterPushTest = uploading
    .then(report(A, Omitted, false, true))
    .then(build(A, Set(AgentDeletion)))
    .then(push(A, false))
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .expect(recovered and b.commit == C1)

  run emptyDiffTest = uploading
    .then(report(A, Empty, false, true))
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .then(send(B))
    .expect(b.phase == Finish)
    .then(send(B))
    .expect(finished and forge.tip == Base and forge.pr == Missing)

  run lostUploadReplyTest = uploading
    .then(report(A, Omitted, false, false))
    .expect(a.pending == Omitted and job.checkpoint.diff == Omitted and not(a.online))
    .then(renew(A))
    .then(send(A))
    .expect(a.pending == NotStored and a.phase == Publisher and job.checkpoint.diff == Omitted)

  run twiceReplacedTest = checkpointed
    .then(expire)
    .then(claim(B, true))
    .then(renew(A))
    .then(expire)
    .then(claim(A, true))
    .expect(twice and job.stage == CheckpointUploaded)
    .then(inspectForge(A))
    .then(send(A))
    .then(build(A, Set(AgentDeletion)))
    .then(push(A, true))
    .then(send(A))
    .expect(job.commit == C3 and forge.commits.get(C3).trailer == G1)

  run recoverUnreportedPushTest = prepared
    .then(push(A, false))
    .then(externalPush)
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .expect(recovered and b.commit == C1 and forge.tip == External)
    .then(send(B))
    .expect(job.commit == C1 and job.stage == BranchPushed)

  run unrelatedPushTest = checkpointed
    .then(externalPush)
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .expect(b.phase == Restore and job.stage == CheckpointUploaded)

  run lostPushResponseTest = prepared
    .then(push(A, false))
    .expect(a.phase == CheckPush and job.stage == CheckpointUploaded)
    .then(inspectForge(A))
    .expect(a.phase == ReportPush and a.commit == C1)
    .then(send(A))
    .expect(job.commit == C1 and job.stage == BranchPushed)

  run lostPushReportTest = prepared
    .then(push(A, true))
    .then(report(A, NotStored, false, false))
    .expect(job.stage == BranchPushed and not(a.online))
    .then(renew(A))
    .then(send(A))
    .expect(a.phase == ReadPr and job.commit == C1)

  run branchTakeoverTest = pushed
    .then(expire)
    .then(claim(B, true))
    .expect(b.phase == InspectBranch)
    .then(inspectForge(B))
    .expect(b.phase == ReadPr)
    .then(pr(B, true))
    .then(pr(B, true))
    .then(pr(B, true))
    .then(send(B))
    .then(send(B))
    .expect(finished and job.commit == C1 and history(forge) == Set(Base, C1))

  run verifiedTakeoverTest = readyToOpen
    .then(pr(A, true))
    .then(pr(A, true))
    .then(send(A))
    .then(expire)
    .then(claim(B, true))
    .expect(b.phase == InspectPr)
    .then(inspectForge(B))
    .expect(b.phase == Finish)
    .then(send(B))
    .expect(finished and forge.pr == Open and job.commit == C1)

  run livePublisherRaceTest = prepared
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .then(send(B))
    .then(build(B, Set(AgentDeletion)))
    .then(push(A, true))
    .expect(competing and b.phase == Pushing)
    .then(push(B, true))
    .expect(b.phase == Merge and b.retries == 1)
    .then(build(B, Set(AgentDeletion)))
    .expect(b.retries == 0)
    .then(push(B, true))
    .expect(history(forge) == Set(Base, C1, C2) and forge.commits.get(C2).trailer == G1)
    .then(send(A))
    .expect(a.phase == Idle and job.grant == G2 and job.stage == CheckpointUploaded)
    .then(send(B))
    .expect(job.commit == C2)

  run operatorMergeTest = prepared
    .then(externalPush)
    .expect(competing)
    .then(push(A, true))
    .expect(a.phase == Merge and a.retries == 1)
    .then(build(A, Set(AgentDeletion)))
    .expect(a.retries == 0 and a.parents.contains(External))
    .then(push(A, true))
    .expect(history(forge) == Set(Base, External, C1))
    .expect(forge.commits.get(C1).deleted == Set(AgentDeletion))

  run rejectExtraDeletionTest = checkpointed
    .then(build(A, Set(AgentDeletion, ExtraDeletion)))
    .expect(a.retries == 1 and forge.tip == Base)
    .then(build(A, Set(AgentDeletion, ExtraDeletion)))
    .expect(exhausted)
    .then(send(A))
    .expect(job.lease == Failed and forge.tip == Base and forge.pr == Missing)

  run concurrentOpenTest = readyToOpen
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .then(pr(B, true))
    .expect(a.phase == OpenPr and b.phase == OpenPr and forge.pr == Missing)
    .then(pr(A, true))
    .expect(collision)
    .then(pr(B, true))
    .expect(b.phase == ReadPr and b.retries == 1)
    .then(pr(B, true))
    .expect(b.phase == UpdatePr)
    .then(pr(B, true))
    .then(pr(B, true))
    .expect(b.retries == 0)
    .then(send(B))
    .expect(job.stage == PrCreated and forge.pr == Open)

  run closedPrTest = readyToOpen
    .then(pr(A, true))
    .then(closePr)
    .then(pr(A, true))
    .expect(a.retries == 1 and a.phase == ReadPr)
    .then(pr(A, true))
    .expect(exhausted)
    .then(send(A))
    .expect(job.lease == Failed and forge.pr == Closed)

  run resumeDraftWithoutPushTest = begin(Draft, false)
    .then(send(A))
    .expect(a.base == Draft and a.session == AnsweredQuestion and forge.pr == DraftPr)
    .then(send(A))
    .then(report(A, Empty, false, true))
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .then(send(B))
    .expect(b.phase == ReadPr)
    .then(pr(B, true))
    .then(pr(B, true))
    .then(pr(B, true))
    .then(send(B))
    .expect(finished and forge.pr == Open and history(forge) == Set(Draft))

  run asking = begin(Base, true).then(send(A)).then(send(A))

  run draftCreationAndRecoveryTest = asking
    .then(report(A, Changes, false, true))
    .then(build(A, Set(AgentDeletion)))
    .then(push(A, true))
    .then(send(A))
    .then(pr(A, true))
    .then(pr(A, false))
    .expect(forge.pr == DraftPr and a.phase == ReadPr and a.retries == 1)
    .then(pr(A, true))
    .then(pr(A, true))
    .then(pr(A, true))
    .then(send(A))
    .expect(job.stage == PrCreated and job.lease == Active)
    .then(expire)
    .then(claim(B, true))
    .then(inspectForge(B))
    .expect(b.phase == Finish)
    .then(send(B))
    .expect(job.lease == InputRequired and forge.pr == DraftPr)

  run questionWithoutChangesTest = asking
    .then(report(A, Empty, false, true))
    .expect(a.phase == Finish)
    .then(send(A))
    .expect(job.lease == InputRequired and forge.pr == Missing and forge.tip == Base)

  // §5.10: the initial attempt is not one of the three retries.
  run productionPublicationRetriesTest = all {
    0.to(2).forall(count => canRetry(count, 3)),
    not(canRetry(3, 3)),
    not(canRetry(4, 3)),
  }
}
