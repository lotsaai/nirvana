module supervision_test {
  import supervision.* from "./supervision"

  val agent = local.get(A)

  // Select the individual linkStep alternatives without a random choice.
  action disconnect = all {
    agent.link == Online,
    change(A, loseLink(agent, Offline)),
  }

  action crash = all {
    agent.link != DaemonDown,
    change(A, loseLink(agent, DaemonDown)),
  }

  run working = init.then(start(A, Ready)).then(sessionStarted(A))

  run unsupportedModelTest = init
    .then(start(A, UnsupportedModel))
    .expect(agent.phase == Failing and agent.child == Absent and agent.workspace == Created)
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released)

  run preparationFailureTest = init
    .then(start(A, PrepFailed))
    .expect(agent.phase == Failing and agent.workspace == Empty)
    .then(report(A, true))
    .expect(authority.lease == Released)

  run missingSessionTest = init
    .then(start(A, Ready))
    .then(interruption(A, ChildCrash))
    .expect(missingSession and agent.phase == Failing)
    .then(stopped(A))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released)

  run twoResumes = working
    .then(disconnect)
    .then(interruption(A, IdleAgent))
    .expect(offlineHang)
    .then(stopped(A))
    .then(resume(A))
    .expect(agent.phase == Executing and agent.resumes == 1 and agent.link == Offline)
    .then(interruption(A, IdleTool))
    .then(stopped(A))
    .then(resume(A))
    .expect(offlineSteer)
    .then(steer(A))
    .expect(agent.phase == Executing and agent.resumes == 2)

  run consecutiveHangsTest = twoResumes
    .then(interruption(A, IdleTool))
    .expect(exhausted and agent.child == Stopping)
    .then(stopped(A))
    .then(renew(A, true))
    .then(uploadCheckpoint(A, true))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released)

  run progressResetsCountTest = twoResumes
    .then(progress(A))
    .expect(agent.resumes == 0)
    .then(interruption(A, IdleAgent))
    .then(stopped(A))
    .then(resume(A))
    .expect(agent.resumes == 1 and agent.child == Running)

  // §5.9: the production policy permits five consecutive resumes, not six.
  run productionResumeLimitTest = all {
    0.to(4).forall(count => canResume(count, 5)),
    not(canResume(5, 5)),
    not(canResume(6, 5)),
  }

  run offlineCrash = working
    .then(disconnect)
    .then(interruption(A, ChildCrash))
    .then(stopped(A))
    .expect(waiting and agent.child == Absent)

  run crashRequiresConfirmationTest = offlineCrash.then(resume(A).fail())

  run disconnectInvalidatesConfirmationTest = offlineCrash
    .then(renew(A, true))
    .expect(confirmedCrash)
    .then(disconnect)
    .expect(waiting)
    .then(renew(A, true))
    .then(resume(A))
    .expect(agent.child == Running and agent.resumes == 1 and agent.link == Online)

  run interrupted = working
    .then(crash)
    .expect(agent.link == DaemonDown and agent.phase == CrashWaiting and agent.child == Stopping)
    .expect(agent.session and agent.resumes == 0 and agent.workspace == Created)
    .then(restart(A))

  run restartRequiresStopTest = interrupted.then(renew(A, true).fail())

  run drained = interrupted
    .then(stopped(A))
    .expect(agent.phase == CrashWaiting and agent.child == Absent and agent.link != Online)

  run restartRequiresConfirmationTest = drained.then(resume(A).fail())

  run restartExecutingTest = drained
    .then(renew(A, true))
    .expect(agent.phase == CrashConfirmed and agent.link == Online)
    .then(resume(A))
    .expect(agent.phase == Executing and agent.child == Running and agent.resumes == 1)
    .expect(agent.session and agent.grant == G1 and agent.workspace == Created)

  run restartWithoutSessionTest = init
    .then(start(A, Ready))
    .then(crash)
    .expect(missingSession and agent.link == DaemonDown)
    .then(restart(A))
    .then(stopped(A))
    .then(renew(A, true))
    .then(cleanup(A))
    .expect(agent.phase == Failing and agent.workspace == Empty)
    .then(report(A, true))
    .expect(authority.lease == Released and not(authority.publishing))

  run restartAtLimitTest = twoResumes
    .then(crash)
    .expect(exhausted and agent.child == Stopping)
    .then(stopped(A))
    .expect(agent.link == DaemonDown and agent.child == Absent)
    .then(restart(A))
    .then(renew(A, true))
    .then(uploadCheckpoint(A, true))
    .expect(agent.phase == Failing and agent.checkpoint == Stored and not(authority.publishing))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released)

  run steering = working
    .then(interruption(A, IdleTool))
    .then(stopped(A))
    .then(resume(A))
    .expect(agent.phase == Steering and agent.resumes == 1)

  run restartSteeringTest = steering
    .then(crash)
    .expect(agent.phase == CrashWaiting and agent.child == Stopping and agent.resumes == 1)
    .then(stopped(A))
    .then(restart(A))
    .then(renew(A, true))
    .then(resume(A))
    .expect(agent.phase == Executing and agent.child == Running and agent.resumes == 2)

  run restartPreparingTest = init
    .then(crash)
    .then(restart(A))
    .expect(agent.phase == Preparing and agent.child == Absent)
    .then(renew(A, true))
    .then(start(A, Ready))
    .expect(agent.phase == Executing and agent.resumes == 0)

  run restartHungAgentTest = working
    .then(interruption(A, IdleAgent))
    .then(crash)
    .then(restart(A))
    .expect(agent.phase == HungAgent and agent.child == Stopping)
    .then(stopped(A))
    .then(renew(A, true))
    .then(resume(A))
    .expect(agent.phase == Executing and agent.resumes == 1)

  run restartedTool = working
    .then(interruption(A, IdleTool))
    .then(crash)
    .then(stopped(A))
    .then(restart(A))
    .expect(agent.phase == HungTool and agent.child == Absent)

  run restartLostRenewalTest = restartedTool.then(renew(A, false)).then(resume(A).fail())

  run restartHungToolTest = restartedTool
    .then(renew(A, true))
    .then(resume(A))
    .expect(agent.phase == Steering and agent.resumes == 1)

  run downCannotStartSessionTest = init.then(start(A, Ready)).then(crash).then(sessionStarted(A).fail())
  run downCannotProgressTest = steering.then(crash).then(progress(A).fail())
  run downCannotResumeTest = working.then(interruption(A, IdleTool)).then(crash)
    .then(stopped(A)).then(resume(A).fail())

  run downCannotRecordResultTest = working.then(crash).then(outcome(A, Usable).fail())
  run downCannotRecordFailureTest = working.then(crash).then(outcome(A, Unusable).fail())

  run unsolicitedError = working
    .then(interruption(A, AgentError))
    .expect(agent.outcome == HarnessError and agent.phase == Failing and agent.child == Stopping)

  run lateResultCannotReplaceErrorTest = unsolicitedError.then(outcome(A, Usable).fail())

  run errorSurvivesRestartTest = unsolicitedError
    .then(crash)
    .then(restart(A))
    .then(stopped(A))
    .then(renew(A, true))
    .expect(agent.outcome == HarnessError and agent.phase == Failing)
    .then(outcome(A, Usable).fail())

  run unusableResultTest = working
    .then(outcome(A, Unusable))
    .then(stopped(A))
    .then(uploadCheckpoint(A, true))
    .expect(agent.phase == Failing and agent.checkpoint == Stored and not(authority.publishing))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released)

  run failedCheckpointDoesNotChangeFailureTest = unsolicitedError
    .then(stopped(A))
    .then(uploadCheckpoint(A, false))
    .expect(agent.outcome == HarnessError and agent.link == Online and not(authority.publishing))
    .then(cleanup(A))
    .expect(failedWithoutCheckpoint)
    .then(report(A, true))
    .expect(authority.lease == Released and authority.settlement == Failed)

  run resultDuringHangStopTest = working
    .then(interruption(A, IdleTool))
    .then(outcome(A, Usable))
    .expect(agent.phase == Finishing and agent.outcome == Usable)
    .then(stopped(A))
    .then(resume(A).fail())

  run cancelWithoutResult = working
    .then(cancel)
    .then(renew(A, true))
    .expect(agent.phase == CancellingCleanup and agent.child == Stopping)

  run restartCancellationTest = cancelWithoutResult
    .then(crash)
    .then(restart(A))
    .expect(agent.phase == CancellingCleanup and agent.child == Stopping)
    .then(stopped(A))
    .then(renew(A, true))
    .then(uploadCheckpoint(A, true))
    .then(cleanup(A))
    .expect(agent.phase == CancellingCleanup and not(authority.publishing))
    .then(report(A, true))
    .expect(authority.lease == Released)

  run cancelCleanupTest = cancelWithoutResult
    .then(stopped(A))
    .then(uploadCheckpoint(A, true))
    .expect(agent.checkpoint == Stored and authority.lease == Cancelling and not(authority.publishing))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released and authority.settlement == Cancelled and agent.phase == Idle)

  run failedCheckpointDoesNotChangeCancellationTest = cancelWithoutResult
    .then(stopped(A))
    .then(uploadCheckpoint(A, false))
    .expect(agent.link == Online and authority.lease == Cancelling and not(authority.publishing))
    .then(cleanup(A))
    .expect(cancelledWithoutCheckpoint)
    .then(report(A, true))
    .expect(authority.lease == Released and authority.settlement == Cancelled)

  run cancelExpiryTest = cancelWithoutResult
    .then(stopped(A))
    .then(uploadCheckpoint(A, true))
    .then(expire)
    .expect(authority.lease == Released and authority.settlement == Cancelled)

  run resultWins = cancelWithoutResult
    .then(outcome(A, Usable))
    .expect(cancelRace and agent.phase == Finishing)
    .then(stopped(A))

  run publishBeforeExpiryTest = resultWins
    .then(uploadCheckpoint(A, true))
    .then(publish(A, true))
    .expect(authority.lease == Active and authority.publishing and agent.checkpoint == Verified)
    .then(expire)
    .expect(authority.lease == Expired and authority.publishing)
    .then(renew(A, true))
    .expect(authority.lease == Active and agent.phase == Finishing)
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released and authority.settlement == Succeeded)

  run recordedBeforeCancelTest = working
    .then(outcome(A, Usable))
    .then(cancel)
    .then(renew(A, true))
    .expect(cancelRace and agent.phase == Finishing)
    .then(crash)
    .expect(durable)
    .then(restart(A))
    .then(stopped(A))
    .then(renew(A, true))
    .expect(agent.phase == Finishing and agent.outcome == Usable and agent.resumes == 0)
    .then(uploadCheckpoint(A, true))
    .then(publish(A, true))
    .expect(authority.publishing and agent.checkpoint == Verified)
    .then(cancel.fail())

  run lostPublicationReply = resultWins
    .then(uploadCheckpoint(A, true))
    .then(publish(A, false))
    .expect(authority.lease == Active and authority.publishing)
    .expect(agent.link == Offline and agent.checkpoint == Stored)

  run lostReplyStillBlocksCancelTest = lostPublicationReply.then(cancel.fail())

  run retryAfterLostPublicationReplyTest = lostPublicationReply
    .then(expire)
    .expect(authority.lease == Expired)
    .then(renew(A, true))
    .then(publish(A, true))
    .expect(authority.publishing and agent.checkpoint == Verified)

  run recorded = working.then(outcome(A, Usable)).then(stopped(A))

  run checkpointStored = recorded.then(uploadCheckpoint(A, true)).expect(storedBeforePublication)

  run publishRequiresStoredCheckpointTest = recorded.then(publish(A, true).fail())

  run cleanupRequiresAcceptedPublicationTest = checkpointStored.then(cleanup(A).fail())

  run offlinePublicationCleanupTest = checkpointStored
    .then(publish(A, true))
    .then(disconnect)
    .then(cleanup(A).fail())

  run finishRequiresCleanupTest = checkpointStored.then(report(A, true).fail())

  run finishAfterPublicationTest = checkpointStored
    .then(publish(A, true))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.settlement == Succeeded)

  run requiredUploadFailureFinishesFailedTest = recorded
    .then(uploadCheckpoint(A, false))
    .expect(agent.outcome == Usable and not(authority.publishing))
    .then(cleanup(A))
    .then(report(A, true))
    .expect(authority.lease == Released and authority.settlement == Failed)

  run storedButUnpublishedExpiryTest = checkpointStored
    .then(expire)
    .then(claim(B, true))
    .expect(local.get(B).phase == Preparing and not(authority.publishing))
    .then(start(B, Ready))
    .expect(local.get(B).child == Running)

  run savedExpiry = recorded
    .then(uploadCheckpoint(A, true))
    .then(publish(A, true))
    .then(expire)
    .expect(authority.lease == Expired and authority.publishing)

  run recovering = savedExpiry
    .then(claim(B, true))
    .expect(takeover and local.get(B).grant == G2 and authority.publishing)

  run takeoverCannotStartTest = recovering.then(start(B, Ready).fail())
  run takeoverBlocksCancelTest = recovering.then(cancel.fail())

  run recoverPublicationTest = recovering
    .then(recover(B, Restored))
    .expect(local.get(B).phase == Finishing and local.get(B).child == Absent)
    .then(cleanup(B))
    .then(report(B, true))
    .expect(authority.lease == Released and authority.settlement == Succeeded and local.get(B).phase == Idle)
    .then(renew(A, true))
    .expect(agent.phase == Discarded)

  run recoverWithoutBaseTest = recovering
    .then(recover(B, BaseUnavailable))
    .expect(local.get(B).phase == Failing and local.get(B).workspace == Empty)
    .then(report(B, true))
    .expect(authority.lease == Released and authority.settlement == Failed)

  run recoverFailedDownloadTest = recovering
    .then(recover(B, DownloadFailed))
    .expect(local.get(B).phase == Failing and local.get(B).child == Absent)
    .then(report(B, true))
    .expect(authority.lease == Released and authority.settlement == Failed)

  run lostTakeoverTest = savedExpiry
    .then(claim(B, false))
    .then(expire)
    .then(claim(B, true))
    .expect(takeover and local.get(B).grant == G3 and authority.publishing)

  run restartRecoveringTest = recovering
    .then(change(B, loseLink(local.get(B), DaemonDown)))
    .then(restart(B))
    .then(renew(B, true))
    .expect(local.get(B).phase == Recovering and local.get(B).child == Absent and local.get(B).link == Online)

  run staleExecution = working
    .then(expire)
    .then(claim(B, true))
    .expect(displaced and agent.child == Running)
    .then(renew(A, true))
    .expect(staleStop and agent.outcome == NoneRecorded and agent.workspace == Created)

  run staleChildBlocksCleanupTest = staleExecution.then(cleanup(A).fail())
  run staleStopRejectsResultTest = staleExecution.then(outcome(A, Usable).fail())

  run downCannotDestroyTest = staleExecution.then(crash).then(stopped(A)).then(cleanup(A).fail())

  run restartDuringDiscardTest = staleExecution
    .then(crash)
    .then(restart(A))
    .expect(staleStop)
    .then(stopped(A))
    .then(cleanup(A))
    .expect(agent.grant == Free and agent.workspace == Empty and agent.child == Absent)
    .expect(local.get(B).grant == G2 and authority.holder == B)

  run delayedResultAfterTwoClaimsTest = working
    .then(expire)
    .then(claim(B, false))
    .then(expire)
    .then(claim(B, true))
    .expect(displaced and authority.grant == G3)
    .then(outcome(A, Usable))
    .then(stopped(A))
    .then(uploadCheckpoint(A, true))
    .then(publish(A, true))
    .expect(agent.phase == Discarded and agent.outcome == NoneRecorded and not(authority.publishing))
}
