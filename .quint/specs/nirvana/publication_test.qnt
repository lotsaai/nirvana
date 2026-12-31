module publication_test {
  import publication.* from "./publication"

  val a = locals.get(A)
  val b = locals.get(B)

  action send(w: Worker): bool = control(w, true)
  action download(w: Worker): bool = inspect(w, Stored, true)

  run prepared = begin(Base, false).then(resumeWork(A, Changes))
    .expect(a.session == AnsweredQuestion and a.base == Base and job.stored.bundle == NotStored)
    .then(compose(A, Clean))
    .expect(a.phase == Upload and job.stored.bundle == NotStored and forge.tip == NoCommit)
  run stored = prepared.then(upload(A, Stored))
    .expect(a.phase == Publish and not(durable) and job.stored.bundle == Changes)
  run publishing = stored.then(send(A))
    .expect(a.phase == Pushing and durable and job.work == G1 and job.result.commit == NoCommit)
  run pushed = publishing.then(push(A, PushAck))
    .expect(pushedStage and a.phase == OpenPr and job.result.commit == NoCommit)

  run normalPublicationTest = pushed.then(pr(A, PrAck))
    .expect(a.phase == Finish and forge.pr.status == Open and forge.pr.body == Formatted(PublisherMessage))
    .then(send(A))
    .expect(finished and job.result.commit == C1 and job.result.pr == forge.pr and evidence)

  run unpublishedExpiryTest = stored
    .then(expire).then(claim(B, true))
    .expect(b.phase == Continue and not(takeover) and job.work == Unassigned)
    .then(send(A))
    .expect(a.phase == Idle and not(durable) and forge.tip == NoCommit)
    .then(resumeWork(B, Changes)).then(compose(B, Clean)).then(upload(B, Stored)).then(send(B))
    .expect(job.work == G2 and job.stored.revision.id == C2)

  run reviveUnpublishedLeaseTest = stored
    .then(expire).then(send(A))
    .expect(not(a.online) and not(durable))
    .then(renew(A)).then(send(A))
    .expect(a.phase == Pushing and job.work == G1 and job.stored.work == G1)

  run lostPublishReplyTest = stored
    .then(control(A, false))
    .expect(durable and not(a.online) and forge.tip == NoCommit)
    .then(renew(A)).then(send(A))
    .expect(a.phase == Pushing and job.work == G1 and job.stored.revision.id == C1)

  run lostClaimReplyTest = publishing
    .then(expire).then(claim(B, false))
    .expect(job.grant == G2 and b.phase == Idle and takeover)
    .then(expire).then(renew(A)).then(claim(A, true))
    .expect(twice and a.phase == InspectState and a.work == G1)

  run lostUploadReplyTest = prepared
    .then(upload(A, StoreReplyLost))
    .expect(a.phase == Upload and a.online and a.retries == 1 and not(durable) and job.stored.bundle == Changes)
    .then(upload(A, Stored)).then(send(A))
    .expect(a.phase == Pushing and a.retries == 0 and job.stored.revision.id == C1)

  run uploadTransportExhaustionTest = prepared
    .then(upload(A, TransferExhausted))
    .expect(a.phase == Upload and a.online and a.retries == 1 and job.stored.bundle == NotStored)
    .then(upload(A, TransferExhausted))
    .expect(storageExhausted and a.online)
    .then(send(A))
    .expect(job.lease == Failed and not(durable) and forge.tip == NoCommit and forge.pr.status == Missing)

  run uploadNonretryableTest = prepared
    .then(upload(A, StorageError))
    .expect(a.phase == Fail(StorageRejected) and a.retries == 0)
    .then(send(A))
    .expect(job.lease == Failed and not(durable) and job.result.commit == NoCommit)

  run continuationDownloadFailureTest = begin(Draft, false)
    .then(resumeDownloadFailed(A))
    .expect(a.session == NotRestored and a.retries == 0)
    .then(send(A))
    .expect(job.lease == Failed and not(durable) and forge.tip == Draft)

  run inspecting = publishing.then(expire).then(claim(B, true))
    .expect(takeover and b.phase == InspectState and b.session == NotRestored and b.work == G1)

  run downloadTransportExhaustionTest = inspecting
    .then(inspect(B, TransferExhausted, true))
    .expect(b.phase == InspectState and b.online and b.retries == 1)
    .then(inspect(B, TransferExhausted, true))
    .expect(storageExhausted)
    .then(send(B))
    .expect(job.lease == Failed and job.stored.bundle == Changes and job.stored.revision.id == C1 and evidence)

  run downloadNonretryableTest = inspecting
    .then(inspect(B, StorageError, true))
    .expect(b.phase == Fail(StorageRejected) and b.retries == 0)
    .then(send(B))
    .expect(job.lease == Failed and job.work == G1 and job.stored.revision.id == C1)

  run missingBaseTest = inspecting
    .then(inspect(B, Stored, false))
    .expect(baseUnavailable and b.retries == 0 and forge.tip == NoCommit)
    .then(send(B))
    .expect(job.lease == Failed and job.stored.bundle == Changes and job.stored.base == Base)

  run absentBranchImportsExactBundleTest = inspecting
    .then(inspect(B, TransferExhausted, true)).then(download(B))
    .expect(b.phase == Pushing and b.retries == 0 and b.revision == job.stored.revision and forge.tip == NoCommit)
    .then(push(B, PushAck)).then(pr(B, PrAck)).then(send(B))
    .expect(finished and job.grant == G2 and job.work == G1 and job.result.commit == C1)
    .expect(forge.commits.get(C1) == job.stored.revision and history(forge) == Set(Base, C1))

  run twiceReplacedTest = inspecting
    .then(renew(A)).then(expire).then(claim(A, true))
    .expect(twice and job.stored.work == G1)
    .then(download(A)).then(push(A, PushAck)).then(pr(A, PrAck)).then(send(A))
    .expect(finished and job.grant == G3 and job.result.commit == C1)
    .expect(forge.commits.get(C1).trailer == G1)

  run publisher = begin(Base, false).then(resumeWork(A, Changes))
  run publisherRejectsDirtyWorkTest = publisher
    .then(compose(A, Dirty))
    .expect(a.phase == Publisher and a.retries == 1 and job.stored.bundle == NotStored)
    .then(compose(A, Clean))
    .expect(a.phase == Upload and a.retries == 0)
    .then(upload(A, Stored))
    .expect(job.stored.revision.clean)

  run publisherRejectsExtraDeletionTest = publisher
    .then(compose(A, ExtraDeleted)).then(compose(A, ExtraDeleted))
    .expect(exhausted and job.stored.bundle == NotStored)
    .then(send(A))
    .expect(job.lease == Failed and forge.tip == NoCommit)

  run publisherErrorsTest = publisher
    .then(compose(A, ToolError)).then(compose(A, ResumeLimit))
    .expect(exhausted)
    .then(send(A))
    .expect(job.lease == Failed and not(durable) and job.stored.bundle == NotStored)

  run refused = publishing.then(externalPush)
    .expect(competing)
    .then(push(A, PushAck))
    .expect(a.phase == ResolveConflict and a.retries == 0 and forge.tip == External)

  run mergeRetriesTest = refused
    .then(compose(A, Dirty))
    .expect(a.phase == ResolveConflict and a.retries == 1 and job.stored.revision.id == C1)
    .then(compose(A, Clean))
    .expect(a.phase == Pushing and a.retries == 0)
    .then(push(A, PushAck)).then(pr(A, PrAck)).then(send(A))
    .expect(finished and job.result.commit == M1 and job.stored.revision.id == C1)
    .expect(history(forge) == Set(Base, C1, External, M1) and safeDeletions and preservedHistory)

  run mergeRejectsMissingMessageAndDeletionTest = refused
    .then(compose(A, BadMessage))
    .expect(a.phase == ResolveConflict and a.retries == 1)
    .then(compose(A, ExtraDeleted))
    .expect(exhausted)
    .then(send(A))
    .expect(job.lease == Failed and job.stored.bundle == Changes and forge.tip == External)

  run refusalAtCapTest = publishing
    .then(push(A, PushError))
    .expect(a.phase == Pushing and a.retries == 1)
    .then(externalPush).then(push(A, PushAck))
    .expect(exhausted and forge.tip == External)
    .then(send(A))
    .expect(job.lease == Failed and job.stored.revision.id == C1 and evidence)

  run unrelatedTipTest = publishing
    .then(externalPush).then(expire).then(claim(B, true)).then(download(B))
    .expect(not(recovered) and b.revision == job.stored.revision and b.phase == Pushing)
    .then(push(B, PushAck))
    .expect(b.phase == ResolveConflict and forge.tip == External)

  run lostPushReplyTest = publishing
    .then(push(A, PushReplyLost))
    .expect(a.phase == Pushing and a.retries == 1 and forge.tip == C1)
    .then(push(A, PushAck)).then(pr(A, PrAck)).then(send(A))
    .expect(finished and job.result.commit == C1 and history(forge) == Set(Base, C1))

  run recoverUnacknowledgedPushTest = publishing
    .then(push(A, PushReplyLost)).then(externalPush)
    .then(expire).then(claim(B, true)).then(inspect(B, Stored, false))
    .expect(recovered and b.phase == OpenPr and b.revision.id == C1 and forge.tip == External)
    .then(pr(B, PrAck)).then(send(B))
    .expect(finished and job.result.commit == C1 and job.result.pr.head == External)

  run originalAndReplacement = inspecting.then(download(B))
    .then(push(A, PushAck))
    .expect(a.phase == OpenPr and b.phase == Pushing)

  run identicalPushRaceTest = originalAndReplacement
    .then(push(B, PushAck))
    .expect(b.phase == OpenPr and history(forge) == Set(Base, C1))
    .then(pr(A, PrAck))
    .expect(collision)
    .then(pr(B, PrAck))
    .expect(b.phase == UpdatePr and b.retries == 0)
    .then(pr(B, PrAck))
    .expect(b.phase == Finish and b.retries == 0)
    .then(send(A))
    .expect(a.phase == Idle and job.lease == Active)
    .then(send(B))
    .expect(finished and job.result.commit == C1 and forge.pr.status == Open)

  run refusedReplacement = inspecting.then(download(B)).then(externalPush)
    .expect(competing and not(history(forge).contains(C1)))
    .then(push(B, PushAck))
    .expect(b.phase == ResolveConflict)

  run replacementRejectsItsOwnTrailerTest = refusedReplacement
    .then(compose(B, BadTrailer))
    .expect(b.phase == ResolveConflict and b.retries == 1 and job.stored.work == G1)
    .then(compose(B, Clean))
    .expect(b.retries == 0)
    .then(push(B, PushAck))
    .expect(forge.tip == M2 and forge.pr.status == Missing and job.lease == Active)
    .expect(forge.commits.get(M2).trailer == G1 and forge.commits.get(M2).message == MergeMessage)

  run recoversNewestMergeBelowExternalTipTest = refusedReplacement
    .then(compose(B, Clean)).then(push(B, PushAck))
    .then(push(A, PushAck))
    .expect(a.phase == OpenPr and forge.tip == M2 and history(forge).contains(C1))
    .then(pr(A, PrAck))
    .expect(normalized(forge.pr.body) == PublisherMessage and forge.pr.head == M2)
    .then(externalPush)
    .expect(forge.tip == LaterExternal and history(forge) == Set(Base, C1, External, M2, LaterExternal))
    .then(renew(A)).then(expire).then(claim(A, true)).then(inspect(A, Stored, false))
    .expect(twice and recovered and a.phase == UpdatePr and a.revision.id == M2 and evidence)
    .then(pr(A, PrAck)).then(send(A))
    .expect(finished and job.grant == G3 and job.work == G1 and job.result.commit == M2)
    .expect(normalized(job.result.pr.body) == MergeMessage and job.result.pr.head == LaterExternal)
    .expect(job.stored.revision.id == C1 and job.stored.revision.message == PublisherMessage)

  run invalidPrResponseTest = pushed
    .then(pr(A, BadOpen))
    .expect(a.phase == UpdatePr and a.retries == 1)
    .then(pr(A, BadBody))
    .expect(exhausted)
    .then(send(A))
    .expect(job.lease == Failed and job.result.commit == NoCommit and job.result.pr.status == Missing)
    .expect(job.stored.bundle == Changes and job.stored.revision.id == C1 and evidence)

  run wrongPrBranchAndHeadTest = pushed
    .then(pr(A, BadBranch))
    .expect(a.phase == UpdatePr)
    .then(pr(A, BadHead))
    .expect(exhausted)

  run wrongPrDestinationAndDraftTest = pushed
    .then(pr(A, BadBase))
    .expect(a.phase == UpdatePr and a.retries == 1)
    .then(pr(A, BadDraft))
    .expect(exhausted)

  run lostPrReplyTest = pushed
    .then(pr(A, PrReplyLost))
    .expect(collision and a.phase == OpenPr and a.retries == 1 and forge.pr.status == Open)
    .then(pr(A, PrAck))
    .expect(a.phase == UpdatePr and a.retries == 1)
    .then(pr(A, PrAck))
    .expect(a.phase == Finish and a.retries == 0)
    .then(send(A))
    .expect(finished and job.result.commit == C1 and forge.pr.status == Open and evidence)

  run takeoverRecreatesClosedPrTest = pushed
    .then(pr(A, PrReplyLost))
    .expect(a.phase == OpenPr and a.retries == 1 and forge.pr.status == Open)
    .then(expire).then(closePr).then(claim(B, true)).then(download(B))
    .expect(b.phase == OpenPr and b.revision.id == C1 and forge.pr.status == Closed)
    .then(pr(B, PrAck)).then(send(B))
    .expect(finished and job.result.commit == C1 and job.result.pr == forge.pr and forge.pr.status == Open and evidence)

  run closedTargetPrFailsTest = begin(Draft, false)
    .then(resumeWork(A, Changes)).then(compose(A, Clean)).then(upload(A, Stored)).then(send(A))
    .then(closePr).then(push(A, PushAck))
    .expect(a.phase == UpdatePr and forge.pr.status == Closed)
    .then(pr(A, PrAck))
    .expect(a.phase == UpdatePr and a.retries == 1 and forge.pr.status == Closed)
    .then(pr(A, PrAck))
    .expect(exhausted)
    .then(send(A))
    .expect(job.lease == Failed and forge.pr.status == Closed and job.stored.bundle == Changes)

  run recoveryReusesDraftTest = begin(Base, true)
    .then(resumeWork(A, Changes)).then(compose(A, Clean)).then(upload(A, Stored)).then(send(A))
    .then(push(A, PushAck)).then(pr(A, PrReplyLost))
    .expect(forge.pr.status == DraftPr and a.phase == OpenPr and a.retries == 1)
    .then(expire).then(claim(B, true)).then(download(B))
    .expect(recovered and b.phase == Finish)
    .then(send(B))
    .expect(job.lease == InputRequired and job.result.commit == C1 and job.result.pr.status == DraftPr)

  run emptyNewTakeoverTest = begin(Base, false)
    .then(resumeWork(A, Empty)).then(upload(A, Stored)).then(send(A))
    .then(expire).then(claim(B, true)).then(inspect(B, Stored, false)).then(send(B))
    .expect(finished and job.result.commit == NoCommit and job.result.pr.status == Missing)
    .expect(job.stored.bundle == Empty and forge.tip == NoCommit and forge.pr.status == Missing)

  run questionWithoutChangesTest = begin(Base, true)
    .then(resumeWork(A, Empty)).then(upload(A, Stored)).then(send(A)).then(send(A))
    .expect(job.lease == InputRequired and job.result.commit == NoCommit and job.result.pr.status == Missing)
    .expect(forge.tip == NoCommit and forge.pr.status == Missing)

  run resumeDraftWithoutPushTest = begin(Draft, false)
    .then(resumeWork(A, Empty))
    .expect(a.base == Draft and a.session == AnsweredQuestion and forge.pr.status == DraftPr)
    .then(upload(A, Stored)).then(send(A))
    .then(expire).then(claim(B, true)).then(inspect(B, Stored, false))
    .expect(b.phase == UpdatePr and forge.pr.status == DraftPr and normalized(forge.pr.body) == NoMessage)
    .then(pr(B, PrAck))
    .expect(forge.pr.status == Open and normalized(forge.pr.body) == OutcomeMessage and forge.pr.base == ExistingBase)
    .then(send(B))
    .expect(finished and job.result.commit == NoCommit and job.result.pr.status == Open and history(forge) == Set(Draft))

  run targetDraftQuestionTest = begin(Draft, true)
    .then(resumeWork(A, Empty)).then(upload(A, Stored)).then(send(A))
    .then(pr(A, PrAck)).then(send(A))
    .expect(job.lease == InputRequired and job.result.commit == NoCommit and job.result.pr.status == DraftPr)
    .expect(normalized(job.result.pr.body) == OutcomeMessage and job.result.pr.base == ExistingBase)

  run changedTargetPrKeepsItsDestinationTest = begin(Draft, false)
    .then(resumeWork(A, Changes)).then(compose(A, Clean)).then(upload(A, Stored)).then(send(A))
    .then(push(A, PushAck)).then(pr(A, PrAck)).then(send(A))
    .expect(finished and job.result.commit == C1 and job.result.pr.base == ExistingBase)
    .expect(job.result.pr.status == Open and normalized(job.result.pr.body) == PublisherMessage)

  // 1197–1201. Initial attempt does not count as a retry.
  run productionPublicationRetriesTest = all {
    0.to(2).forall(count => canRetry(count, 3)),
    not(canRetry(3, 3)),
    not(canRetry(4, 3)),
    refusedPush({ ...idle, phase: Pushing, retries: 2 }, 3).phase == ResolveConflict,
    refusedPush({ ...idle, phase: Pushing, retries: 2 }, 3).retries == 2,
    refusedPush({ ...idle, phase: Pushing, retries: 3 }, 3).phase == Fail(RetriesSpent),
  }
}
