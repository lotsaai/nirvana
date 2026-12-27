module control_plane_test {
  import control_plane.* from "./control_plane"

  val firstJob = queue.get(First)
  val secondJob = queue.get(Second)

  pure def original(op: Call): Request = request(A, G1, op, Original)

  pure def readFrom(w: Worker, lease: Grant, execution: Grant): Request = {
    ...request(w, lease, Read, Original), execution: execution,
  }

  action expireFirst = update(First, expire(firstJob))
  action cancelFirst = update(First, cancel(firstJob))

  run leased = begin(NewBranch, false).then(acquire(First, A))
  run running = leased.then(deliver(original(Start)))
  run publishing = running.then(deliver(original(Publish)))
  run stored = publishing.then(deliver(original(Upload)))
  run pushedWork = stored.then(deliver(original(Push)))
  run verified = pushedWork.then(deliver(original(Verify)))
  run repliedOnPr = verified.then(deliver(original(Ask))).then(create(Reply))

  // §5.4, checks 1–3: even a due deadline must wait for valid content, socket and owner.
  run validationPrecedenceTest = {
    val malformed = { ...original(Start), valid: false }
    val foreign = request(B, G1, Publish, Original)
    val mismatched = { ...original(Start), execution: G2 }
    begin(NewBranch, false)
      .expect(answer(original(Start)) == NoSuchExecution)
      .then(acquire(First, A))
      .then(socket(A))
      .expect(noEffect(decide(malformed, true), firstJob, BadRequest))
      .expect(noEffect(decide(mismatched, true), firstJob, NotConnected))
      .expect(noEffect(decide(foreign, true), firstJob, NoSuchExecution))
      .then(socket(A))
      .expect(noEffect(decide(mismatched, true), firstJob, NoSuchExecution))
      .expect(noEffect(decide(original(Read), true), firstJob, NoSuchExecution))
  }

  // Checks 4, 6–8: expiry beats content-specific refusals, not vice versa.
  run renewalOnRefusalTest = {
    val badAgent = { ...original(Start), acceptedAgent: false }
    leased
      .expect(decide(badAgent, true).answer == LeaseExpired)
      .expect(not(decide(badAgent, true).renewed) and decide(badAgent, true).job.lease == Expired)
      .expect(decide(badAgent, false).answer == BadRequest and decide(badAgent, false).renewed)
      .expect(Set(Publish, Push, Verify, Finish, Ask, ConfirmCancel).forall(op => {
        val d = decide(original(op), false)
        d.answer == BadTerminal and d.renewed and d.job == firstJob
      }))
      .then(deliver(original(Fail)))
      .expect(firstJob.status == Failed and firstJob.lease == Settled)
  }

  // Check 5 precedes the released-lease refusal, but never bypasses checks 1–3.
  run settlementReplayTest = verified
    .then(deliver(original(Finish)))
    .expect(firstJob.status == Completed and firstJob.lease == Settled)
    .expect(answer(original(Fail)) == Ok)
    .expect(answer(request(A, G1, Finish, Other)) == BadRequest)
    .expect(Set(Renew, Start, Publish, Upload, Push, Verify).forall(op => answer(original(op)) == StaleLease))
    .expect(answer(request(B, G1, Finish, Original)) == NoSuchExecution)
    .then(socket(A))
    .expect(answer(original(Finish)) == NotConnected)
    .expect(answer({ ...original(Finish), valid: false }) == BadRequest)

  run startReplayDuringCancelTest = running
    .expect(answer(original(Start)) == Ok and answer(request(A, G1, Start, Other)) == BadRequest)
    .then(cancelFirst)
    .expect(cancellingStart and answer(original(Renew)) == CancelPending)
    .expect(answer(original(Start)) == CancelPending and decide(original(Start), false).job == firstJob)
    .then(deliver(original(Publish)))
    .expect(firstJob.status == Publishing and answer(original(Start)) == Ok)
    .expect(answer(original(Publish)) == Ok and answer(request(A, G1, Publish, Other)) == BadRequest)
    .then(cancelFirst.fail())

  run cancelBeforeStartTest = leased
    .then(cancelFirst)
    .expect(answer(original(Publish)) == BadTerminal and answer(original(Start)) == CancelPending)
    .then(deliver(original(Start)))
    .expect(cancellingStart)
    .then(deliver(original(ConfirmCancel)))
    .expect(firstJob.status == Cancelled and answer(original(ConfirmCancel)) == Ok)
    .expect(answer(original(Start)) == StaleLease)

  run cancelDeadlineTest = running
    .then(cancelFirst)
    .expect(decide(original(Publish), true).answer == StaleLease)
    .then(expireFirst)
    .expect(firstJob.status == Cancelled and firstJob.lease == Revoked)
    .expect(answer(original(Finish)) == StaleLease and answer(original(Renew)) == StaleLease)
    .then(acquire(First, B).fail())

  run queuedCancelTest = leased
    .then(expireFirst)
    .then(cancelFirst)
    .expect(firstJob.status == Cancelled and answer(original(Renew)) == StaleLease)
    .then(delete(First).fail())

  run revivePriorStatusTest = leased
    .then(expireFirst)
    .expect(revivedCandidate and firstJob.status == Queued and answer(original(Start)) == LeaseExpired)
    .then(deliver(original(Renew)))
    .expect(firstJob.status == Leased)
    .then(deliver(original(Start)))
    .then(expireFirst)
    .then(deliver(original(Renew)))
    .expect(firstJob.status == Running)
    .then(deliver(original(Publish)))
    .then(expireFirst)
    .expect(requeuedPublication and answer(original(Upload)) == LeaseExpired)
    .then(deliver(original(Renew)))
    .expect(firstJob.status == Publishing and firstJob.stage == PublishingWork)
    .then(deliver(original(Upload)))
    .then(expireFirst)
    .expect(firstJob.status == Publishing and firstJob.lease == Expired)
    .then(deliver(original(Renew)))
    .expect(firstJob.status == Publishing and firstJob.stage == CheckpointUploaded)

  run earlyUploadReplayTest = running
    .then(deliver(original(Upload)))
    .expect(firstJob.status == Running and firstJob.stage == NoPublication)
    .then(deliver(original(Publish)))
    .expect(firstJob.stage == CheckpointUploaded and decide(original(Upload), false).job == firstJob)
    .then(deliver(original(Push)))
    .expect(decide(original(Upload), false).job.stage == BranchPushed)
    .expect(answer(request(A, G1, Upload, Other)) == BadRequest)
    .expect(answer(original(Finish)) == BadTerminal and answer(original(Ask)) == BadTerminal)
    .expect(answer(original(Push)) == Ok and answer(request(A, G1, Push, Other)) == BadRequest)
    .expect(answer({ ...original(Verify), matchingPr: false }) == BadRequest)
    .then(deliver(original(Verify)))
    .expect(answer(original(Verify)) == Ok and answer(request(A, G1, Verify, Other)) == BadRequest)

  run uncheckpointedReassignmentTest = publishing
    .then(expireFirst)
    .expect(requeuedPublication)
    .then(acquire(First, B))
    .expect(firstJob == { ...fresh(NewBranch), status: Leased, grant: G2, lease: Active })
    .expect(answer(original(Renew)) == StaleLease and answer(original(Upload)) == StaleLease)
    .expect(answer(readFrom(B, G2, G1)) == NoSuchExecution)
    .then(deliver(request(B, G2, Start, Original)))
    .then(deliver(request(B, G2, Publish, Original)))
    .expect(answer(request(B, G2, Finish, Original)) == BadTerminal)
    .then(deliver(request(B, G2, Upload, Original)))
    .then(deliver(request(B, G2, Finish, Original)))
    .expect(firstJob.status == Completed and firstJob.work == G2)

  run takeoverCannotRestartTest = stored
    .then(expireFirst)
    .then(acquire(First, B))
    .expect(takeover and answer(readFrom(B, G2, G1)) == Ok)
    .expect(Set(Start, Publish).forall(op => {
      val d = decide(request(B, G2, op, Original), false)
      d.answer == BadTerminal and d.renewed and d.job == firstJob
    }))
    .then(deliver(request(B, G2, Finish, Original)))
    .expect(firstJob.status == Completed and firstJob.work == G1)

  run repeatedTakeoverTest = stored
    .then(expireFirst)
    .then(acquire(First, B))
    .then(deliver(request(B, G2, Upload, Original)))
    .expect(firstJob.work == G1 and firstJob.stage == CheckpointUploaded)
    .then(expireFirst)
    .then(acquire(First, A))
    .expect(answer(readFrom(A, G3, G1)) == Ok and answer(readFrom(A, G3, G2)) == NoSuchExecution)
    .then(deliver(request(A, G3, Push, Original)))
    .expect(answer(request(A, G3, Start, Original)) == BadTerminal)
    .then(deliver(request(A, G3, Verify, Original)))
    .then(expireFirst)
    .then(acquire(First, B))
    .expect(answer(request(B, G2, Renew, Original)) == StaleLease)
    .then(deliver(request(B, G4, Finish, Original)))
    .expect(firstJob.status == Completed and firstJob.work == G1 and firstJob.grant == G4)

  run prConflictTest = pushedWork
    .then(create(TargetPr))
    .expect(answer(original(Verify)) == BadRequest and decide(original(Verify), false).renewed)
    .expect(admission(NewBranch, Other) == ReplaySecond and admission(Resume, Other) == Refused)
    .then(acquire(Second, B))
    .then(deliver(request(B, G4, Fail, Original)))
    .then(deliver(original(Verify)))
    .expect(firstJob.stage == PrCreated and admission(TargetPr, Fresh) == PrConflict)
    .expect(admission(TargetPr, Original) == ReplayFirst)
    .then(deliver(original(Finish)))
    .expect(admission(TargetPr, Fresh) == Create)

  run deleteReleasesKeysTest = begin(NewBranch, false)
    .expect(admission(TargetPr, Original) == ReplayFirst)
    .then(delete(First))
    .expect(firstJob.status == Unissued and admission(NewBranch, Original) == Create)
    .then(create(NewBranch))
    .then(create(TargetPr))
    .expect(admission(TargetPr, Fresh) == PrConflict)
    .then(delete(Second))
    .expect(admission(TargetPr, Other) == Create)
    .then(create(TargetPr))
    .expect(firstJob.status == Queued and admission(TargetPr, Other) == ReplaySecond)

  run expiredIsNotUnclaimedTest = leased
    .then(expireFirst)
    .expect(firstJob.status == Queued and firstJob.lease == Expired)
    .then(delete(First).fail())

  run oneReplyTest = stored
    .then(deliver(original(Ask)))
    .expect(admission(Reply, Fresh) == Create)
    .then(create(Reply))
    .expect(answered and not(ownsPr(secondJob)) and source(Second) == G1)
    .expect(admission(NewBranch, Original) == ReplayFirst and admission(Reply, Other) == ReplaySecond)
    .expect(admission(Reply, Original) == Refused and admission(NewBranch, Other) == Refused)
    .expect(admission(Reply, Fresh) == Refused and admission(Resume, Fresh) == Refused)
    .then(delete(Second))
    .expect(admission(Reply, Other) == Refused and admission(Resume, Other) == Create)
    .then(create(Reply).fail())

  run resumeDeletedReplyTest = repliedOnPr
    .expect(ownsPr(secondJob) and admission(TargetPr, Fresh) == PrConflict)
    .then(delete(Second))
    .then(create(TargetPr))
    .expect(admission(Resume, Other) == Refused and admission(Resume, Fresh) == PrConflict)
    .then(delete(Second))
    .then(create(Resume))
    .expect(resumed and source(Second) == G1 and admission(TargetPr, Fresh) == PrConflict)
    .expect(admission(Resume, Other) == ReplaySecond and admission(Reply, Other) == Refused)
    .then(delete(Second))
    .then(create(Resume))
    .then(acquire(Second, B))
    .expect(answer(readFrom(B, G4, G1)) == Ok)
    .then(deliver(request(B, G4, Fail, Original)))
    .expect(admission(Resume, Fresh) == Create and admission(Reply, Fresh) == Refused)

  run resumeArchivedReplyTest = begin(Resume, true)
    .expect(admission(TargetPr, Other) == PrConflict)
    .then(delete(First))
    .expect(admission(Resume, Original) == Create)
    .then(create(Resume))
    .then(cancelFirst)
    .then(create(Resume))
    .expect(ownsPr(secondJob) and source(Second) == G1)
    .then(acquire(Second, B))
    .expect(answer(readFrom(B, G4, G1)) == Ok)

  run resumeAfterFailureTest = begin(Resume, false)
    .then(acquire(First, B))
    .then(deliver(request(B, G2, Fail, Original)))
    .then(create(Resume))
    .expect(resumed and source(Second) == G1 and not(ownsPr(secondJob)))

  // Each claim reads the execution that asked or the work it recovers, never both.
  run continuationReadScopeTest = repliedOnPr
    .then(acquire(Second, B))
    .then(deliver(request(B, G4, Start, Original)))
    .then(deliver(request(B, G4, Publish, Original)))
    .then(update(Second, expire(secondJob)))
    .then(acquire(Second, A))
    .expect(answer(readFrom(A, G3, G1)) == Ok and answer(readFrom(A, G3, G4)) == NoSuchExecution)
    .then(deliver(request(A, G3, Start, Original)))
    .then(deliver(request(A, G3, Publish, Original)))
    .then(deliver(request(A, G3, Upload, Original)))
    .then(update(Second, expire(secondJob)))
    .then(acquire(Second, B))
    .expect(answer(readFrom(B, G2, G3)) == Ok and answer(readFrom(B, G2, G1)) == NoSuchExecution)
    .expect(answer(readFrom(A, G2, G3)) == NoSuchExecution and answer(readFrom(A, G3, G1)) == StaleLease)
    .then(socket(B))
    .expect(answer(readFrom(B, G2, G3)) == NotConnected)
    .then(socket(B))
    .then(update(Second, expire(secondJob)))
    .expect(answer(readFrom(B, G2, G3)) == LeaseExpired and answer(readFrom(B, G2, G1)) == NoSuchExecution)
    .then(deliver(request(B, G2, Renew, Original)))
    .then(deliver(request(B, G2, Ask, Original)))
    .expect(secondJob.status == InputRequired and admission(Resume, Fresh) == Refused)
}
