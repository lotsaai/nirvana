module control_plane_test {
  import control_plane.* from "./control_plane"

  val firstJob = queue.get(First)
  val secondJob = queue.get(Second)

  pure def original(op: Call): Request = request(A, G1, op, Original)

  pure def withPr(r: Request): Request = { ...r, hasCommit: true, hasPr: true }

  def renewal(w: Worker, g: Grant): Entry = batch(w, Set(g), Set()).entries.get(g)

  def refused(r: Request, reason: Answer): bool = {
    val d = decide(r, false)
    d.answer == reason and d.renewed and d.job == queue.get(issued.get(r.lease).job)
  }

  action expireFirst = update(First, expire(firstJob))
  action cancelFirst = update(First, cancel(firstJob))

  run leased = begin(NewBranch, false).then(acquire(First, A))
  run running = leased.then(deliver(original(Start)))
  run stored = running.then(upload(G1))
  run publishing = stored.then(deliver(original(Publish)))
  run repliedOnPr = publishing.then(deliver(withPr(original(Ask)))).then(create(Reply))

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
  }

  // Checks 4, 6–8: expiry beats content-specific refusals, not vice versa.
  run renewalOnRefusalTest = {
    val badAgent = { ...original(Start), acceptedAgent: false }
    leased
      .expect(decide(badAgent, true).answer == LeaseExpired)
      .expect(not(decide(badAgent, true).renewed) and decide(badAgent, true).job.lease == Expired)
      .expect(decide(badAgent, false).answer == BadRequest and decide(badAgent, false).renewed)
      .expect(Set(Publish, Finish, Ask, ConfirmCancel).forall(op => {
        val d = decide(original(op), false)
        d.answer == BadTerminal and d.renewed and d.job == firstJob
      }))
      .then(deliver(original(Fail)))
      .expect(firstJob.status == Failed and firstJob.lease == Settled)
  }

  // Check 5 precedes the released-lease refusal, but never bypasses checks 1–3.
  run settlementReplayTest = publishing
    .then(deliver(withPr(original(Finish))))
    .expect(firstJob.status == Completed and firstJob.lease == Settled)
    .expect(answer(original(Fail)) == Ok)
    .expect(answer(request(A, G1, Finish, Other)) == BadRequest)
    .expect(Set(Start, Publish).forall(op => answer(original(op)) == StaleLease))
    .expect(renewal(A, G1) == { status: Stale, download: NoneYet })
    .expect(answer(request(B, G1, Finish, Original)) == NoSuchExecution)
    .then(socket(A))
    .expect(answer(original(Finish)) == NotConnected)
    .expect(answer({ ...original(Finish), valid: false }) == BadRequest)

  run startReplayDuringCancelTest = running
    .expect(answer(original(Start)) == Ok and answer(request(A, G1, Start, Other)) == BadRequest)
    .then(cancelFirst)
    .expect(cancellingStart and renewal(A, G1).status == CancelPending)
    .expect(answer(original(Start)) == CancelPending and decide(original(Start), false).job == firstJob)
    .expect(refused(original(Publish), BadTerminal))
    .then(upload(G1))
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

  run cancelDeadlineTest = stored
    .then(cancelFirst)
    .expect(decide(original(Publish), true).answer == StaleLease)
    .then(expireFirst)
    .expect(firstJob.status == Cancelled and firstJob.lease == Revoked)
    .expect(answer(original(Finish)) == StaleLease and renewal(A, G1).status == Stale)
    .then(acquire(First, B).fail())

  run queuedCancelTest = leased
    .then(expireFirst)
    .then(cancelFirst)
    .expect(firstJob.status == Cancelled and renewal(A, G1).status == Stale)
    .then(delete(First).fail())

  run revivePriorStatusTest = leased
    .then(expireFirst)
    .expect(revivedCandidate and firstJob.status == Queued and answer(original(Start)) == LeaseExpired)
    .then(renew(A, Set(G1)))
    .expect(firstJob.status == Leased)
    .then(deliver(original(Start)))
    .then(expireFirst)
    .then(renew(A, Set(G1)))
    .expect(firstJob.status == Running)
    .then(upload(G1))
    .then(deliver(original(Publish)))
    .then(expireFirst)
    .expect(firstJob.status == Publishing and firstJob.lease == Expired)
    .then(renew(A, Set(G1)))
    .expect(firstJob.status == Publishing and firstJob.lease == Active)

  run checkpointGateTest = running
    .expect(refused(original(Publish), BadTerminal))
    .then(socket(A))
    .then(upload(G1))
    .expect(checkpoints == Set(G1) and firstJob.status == Running and firstJob.lease == Active)
    .expect(answer(original(Publish)) == NotConnected)
    .then(socket(A))
    .then(deliver(original(Publish)))
    .expect(firstJob.status == Publishing and firstJob.work == G1)
    .expect(decide(original(Publish), false).job == firstJob and answer(original(Publish)) == Ok)
    .expect(refused(request(A, G1, Publish, Other), BadRequest))

  run uploadWithoutStartTest = leased
    .then(upload(G1))
    .then(cancelFirst)
    .expect(refused(original(Publish), BadTerminal))

  run settlementContentTest = publishing
    .expect(Set(Finish, Ask).forall(op => and {
      refused({ ...original(op), hasCommit: true }, BadRequest),
      refused({ ...original(op), hasPr: true, matchingPr: false }, BadRequest),
      answer({ ...original(op), hasPr: true }) == Ok,
    }))
    .expect(decide({ ...original(Finish), hasCommit: true }, true).answer == LeaseExpired)
    .then(deliver({ ...original(Finish), hasPr: true }))
    .expect(ownsPr(firstJob) and firstJob.status == Completed)

  run failureContentTest = leased.then(cancelFirst)
    .expect(Set(Fail, ConfirmCancel).forall(op => and {
      refused({ ...original(op), hasPr: true }, BadRequest),
      refused({ ...original(op), hasCommit: true }, BadRequest),
      refused({ ...original(op), acceptedAgent: false }, BadRequest),
      answer(original(op)) == Ok,
    }))

  run uploadedBeforeExpiryTest = stored
    .then(expireFirst)
    .expect(firstJob.status == Queued and checkpoints == Set(G1))
    .then(acquire(First, B))
    .expect(firstJob.status == Leased and firstJob.work == NoneYet and download(issued.get(G2)) == NoneYet)
    .expect(renewal(A, G1).status == Stale and answer(original(Publish)) == StaleLease)
    .then(deliver(request(B, G2, Start, Original)))
    .expect(refused(request(B, G2, Publish, Original), BadTerminal))
    .then(upload(G2))
    .expect(checkpoints == Set(G1, G2))
    .then(deliver(request(B, G2, Publish, Original)))
    .then(deliver(request(B, G2, Finish, Original)))
    .expect(firstJob.status == Completed and firstJob.work == G2)

  run takeoverCannotRestartTest = publishing
    .then(expireFirst)
    .then(acquire(First, B))
    .expect(takeover and renewal(B, G2).download == G1)
    .expect(Set(Start, Publish).forall(op => {
      val d = decide(request(B, G2, op, Original), false)
      d.answer == BadTerminal and d.renewed and d.job == firstJob
    }))
    .then(deliver(request(B, G2, Finish, Original)))
    .expect(firstJob.status == Completed and firstJob.work == G1)

  run repeatedTakeoverTest = publishing
    .then(expireFirst)
    .then(acquire(First, B))
    .expect(issued.get(G2).recover == G1)
    .then(expireFirst)
    .then(acquire(First, A))
    .expect(renewal(A, G3).download == G1 and renewal(B, G2).status == Stale)
    .then(deliver(withPr(request(A, G3, Ask, Original))))
    .expect(firstJob.status == InputRequired and firstJob.work == G1 and firstJob.grant == G3)
    .then(create(Reply))
    .expect(reply.execution == G1 and reply.pr and not(secondJob.targetBranch))
    .then(acquire(Second, B))
    .expect(renewal(B, G4).download == G1)

  run prConflictTest = publishing
    .then(create(TargetPr))
    .expect(Set(Finish, Ask).forall(op => refused(withPr(original(op)), BadRequest)))
    .expect(admission(NewBranch, Other) == ReplaySecond and admission(Resume, Other) == Refused)
    .then(acquire(Second, B))
    .then(deliver(request(B, G4, Fail, Original)))
    .expect(answer(withPr(original(Finish))) == Ok)
    .expect(admission(TargetPr, Original) == ReplayFirst)
    .then(deliver(withPr(original(Finish))))
    .expect(ownsPr(firstJob) and admission(TargetPr, Fresh) == Create)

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

  run oneReplyTest = publishing
    .then(deliver(original(Ask)))
    .expect(admission(Reply, Fresh) == Create)
    .then(create(Reply))
    .expect(answered and not(ownsPr(secondJob)) and secondJob.targetBranch and source(Second) == G1)
    .expect(admission(NewBranch, Original) == ReplayFirst and admission(Reply, Other) == ReplaySecond)
    .expect(admission(Reply, Original) == Refused and admission(NewBranch, Other) == Refused)
    .expect(admission(Reply, Fresh) == Refused and admission(Resume, Fresh) == Refused)
    .then(delete(Second))
    .expect(admission(Reply, Other) == Refused and admission(Resume, Other) == Create)
    .then(create(Reply).fail())

  run resumeDeletedReplyTest = repliedOnPr
    .expect(ownsPr(secondJob) and not(secondJob.targetBranch) and admission(TargetPr, Fresh) == PrConflict)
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
    .expect(renewal(B, G4).download == G1 and not(secondJob.targetBranch))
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
    .expect(renewal(B, G4).download == G1)

  run resumeAfterFailureTest = begin(Resume, false)
    .then(acquire(First, B))
    .then(deliver(request(B, G2, Fail, Original)))
    .then(create(Resume))
    .expect(resumed and source(Second) == G1 and not(ownsPr(secondJob)))

  run continuationDownloadScopeTest = repliedOnPr
    .then(acquire(Second, B))
    .then(deliver(request(B, G4, Start, Original)))
    .then(upload(G4))
    .then(update(Second, expire(secondJob)))
    .then(acquire(Second, A))
    .expect(issued.get(G3).recover == NoneYet and renewal(A, G3).download == G1)
    .then(deliver(request(A, G3, Start, Original)))
    .then(update(Second, cancel(secondJob)))
    .expect(renewal(A, G3) == { status: CancelPending, download: G1 })
    .then(upload(G3))
    .then(deliver(request(A, G3, Publish, Original)))
    .then(update(Second, expire(secondJob)))
    .then(acquire(Second, B))
    .expect(issued.get(G2).resume == NoneYet and renewal(B, G2).download == G3)
    .expect(renewal(A, G3) == { status: Stale, download: NoneYet })
    .then(socket(B))
    .expect(batch(B, Set(G2), Set()).answer == NotConnected)
    .then(socket(B))
    .then(update(Second, expire(secondJob)))
    .expect(renewal(B, G2).download == G3)
    .then(renew(B, Set(G2)))
    .then(deliver(request(B, G2, Ask, Original)))
    .expect(secondJob.status == InputRequired and admission(Resume, Fresh) == Refused)

  run mixedBatchTest = running
    .then(expireFirst)
    .then(acquire(First, A))
    .then(create(TargetPr))
    .then(acquire(Second, A))
    .then(update(Second, cancel(secondJob)))
    .then(expireFirst)
    .expect(batch(A, Set(G1, G2, G4), Set()).entries == Map(
      G1 -> { status: Stale, download: NoneYet },
      G2 -> { status: Ok, download: NoneYet },
      G4 -> { status: CancelPending, download: NoneYet }))
    .then(renew(A, Set(G1, G2, G4)))
    .expect(firstJob.lease == Active and firstJob.status == Leased and secondJob.status == Cancelling)
    .expect(batch(A, Set(G2, G4), Set(G4)).entries.get(G4).status == Stale)
    .expect(batch(A, Set(G2, G4), Set(G4)).updated.get(Second).status == Cancelled)

  run reviveBothTest = running
    .then(create(TargetPr))
    .then(acquire(Second, A))
    .then(expireFirst)
    .then(update(Second, expire(secondJob)))
    .expect(batch(A, Set(G1), Set()).updated.get(Second) == secondJob)
    .then(renew(A, Set(G1, G4)))
    .expect(firstJob.status == Running and secondJob.status == Leased and
      firstJob.lease == Active and secondJob.lease == Active)

  run rejectWholeBatchTest = running
    .then(create(TargetPr))
    .then(acquire(Second, B))
    .then(expireFirst)
    .expect(batch(A, Set(), Set()).answer == BadRequest)
    .expect(Set(G2, G4).forall(g => {
      val b = batch(A, Set(G1, g), Set(G4))
      b.answer == NoSuchExecution and b.entries.keys() == Set() and b.updated == queue
    }))
    .then(socket(A))
    .expect(batch(A, Set(G1, G4), Set()).answer == NotConnected)
    .then(socket(A))
    .then(renew(A, Set(G1, G4)).fail())

  run lateUploadTest = running.then(expireFirst).then(acquire(First, B))
    .then(upload(G1))
    .expect(checkpoints == Set(G1) and firstJob.grant == G2 and firstJob.status == Leased)
    .then(deliver(request(B, G2, Start, Original)))
    .expect(refused(request(B, G2, Publish, Original), BadTerminal))
}
