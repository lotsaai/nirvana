module Machine {
  import Journey(lifetime = 6, idleLimit = 3, workerIds = Set(1,2),
    target = { explicit: 7, baseBranch: 8, defaultBranch: 9, existing: false,
               originalDraft: false, questionDraft: false }).* from "./Journey"
  run working = init.then(startWork).expect(cp.phase == Running and w.io.file)
  run recorded = working.then(toPublisher(Completed,true)).then(buildCommit(10)).then(reportHead)
    .expect(w.ackCommit == 10 and cp.recorded.commitId == 10 and persisted)
  run latePush = recorded.then(push).then(disconnect(true,false)).then(elapse(6))
    .then(obtain(2)).expect(f.flight and w.saved.commitId == 10)
  run staleBaseTest = latePush.then(fetch).then(pushed).expect(completionBound and w.stage == "check")
    .then(prepare).then(launch).expect(staleBase and sameFetch and pipelineSafe)
  run beforeFetchTest = latePush.then(pushed).expect(completionBound)
    .then(fetch).then(recoverPush).expect(recovered and takeoverData)
  // All prefixes advance one real step at a time, so invariants also see setup.
  action advance = any { obtain(1), performWork, reports, kill, sweep,
    all { w.startedAck, ended(Completed,true) } }
  action stress = {
    nondet roll = 1.to(10).oneOf()
    if (not(w.startedAck)) advance
    else if (w.stage == "work" and roll <= 3) any { elapse(3), detect, childCrash(false) }
    else if (roll <= 6) any { advance, supervise, faults, elapse(1) }
    else any { advance, step }
  }
  action publication = {
    nondet roll = 1.to(10).oneOf()
    if (w.id == 0 or (w.id == 3 and w.stage != "push" and f.pushed == 0 and not(f.flight)))
      advance
    else if (f.flight and w.id == 3 and not(conn.daemon))
      any { obtain(2), elapse(6), pushed }
    else if (w.id != 3 and f.flight) any { fetch, pushed, prepare }
    else if (w.id != 3 and w.stage == "ready") any { launch, step }
    else if (w.id == 3 and not(conn.daemon))
      any { obtain(2), elapse(6), pushed, reopen }
    else if (w.id == 3 and f.flight and roll <= 8) disconnect(true,false)
    else if (w.id == 3 and roll <= 2) disconnect(true,false)
    else any { advance, obtain(2), supervise, faults, elapse(1), remoteAdvance(f.head+1) }
  }
  run publishedTest = recorded.then(push).expect(pushedByWorker).then(pushed)
    .then(verify).then(finishWork).expect(finished and pipelineSafe and f.base == 7)
  run merged = recorded.then(push).then(conflict(11)).then(buildCommit(12))
    .then(enqueue).then(send).then(transaction)
    .expect(cp.recorded.commitId == 12 and w.ackCommit == 10 and w.stage == "record")
    .then(retryableFailure).expect(durable and w.stage == "record")
    .then(send).then(transaction).then(deliver).expect(w.ackCommit == 12)
  run mergeTest = merged.then(push).expect(pushedByWorker).then(pushed)
    .then(ensurePR).then(disconnect(true,false)).then(reconnect)
    .then(verify).then(finishWork)
    .expect(pipelineSafe and f.opened == 1 and cp.finalData.commitId == 12)
  run takePushedTest = merged.then(push).then(disconnect(true,false)).then(elapse(6))
    .then(pushed).then(obtain(2)).expect(takeoverData and w.saved.commitId == 12)
    .then(fetch).then(remoteAdvance(13)).then(recoverPush)
    .expect(recovered and takeoverData and not(w.io.ran) and w.tip == 12)
    .then(verify).then(storeResult).then(reportHead)
    .expect(finished and publishResult and sys.r2.keys().contains(3) and not(persisted))
  run takeAbsentTest = merged.then(disconnect(true,false)).then(elapse(6))
    .then(obtain(2)).then(fetch).then(remoteAdvance(13)).then(prepare)
    .expect(takeoverData and sameFetch and w.workspaceBase == 11 and f.head == 13)
    .then(launch).then(session).then(reportHead).expect(cp.phase == Running and w.io.ran)
  run takeBeforeRecordTest = working.then(toPublisher(Completed,true)).then(disconnect(true,false))
    .then(elapse(6)).then(obtain(2)).expect(w.saved.commitId == 0)
    .then(fetch).then(prepare).then(launch).expect(w.io.ran)
  run noChangesTest = working.then(toPublisher(Completed,false)).then(buildCommit(10))
    .then(finishWork).expect(finished and pipelineSafe and not(f.pr) and f.pushed == 0)
  run draftTest = working.then(toPublisher(InputRequired,true)).then(buildCommit(10))
    .then(reportHead).then(push).then(pushed).then(verify).then(finishWork)
    .expect(pipelineSafe and f.draft and cp.comment and cp.finalData.origin == 3)
  run noPrQuestionTest = working.then(toPublisher(InputRequired,false)).then(buildCommit(5))
    .then(finishWork).expect(pipelineSafe and cp.comment and not(f.pr) and cp.finalData.commitId == 1)
  run answeredBySuccessorTest = working.then(toPublisher(InputRequired,true)).then(buildCommit(10))
    .then(reportHead).then(push).then(pushed).then(disconnect(true,false))
    .then(elapse(6)).then(obtain(2)).then(fetch).then(recoverPush)
    .then(verify).then(storeResult).then(reportHead)
    .expect(cp.comment and cp.finalData.origin == 3 and cp.latest.eid == 5 and
      sys.r2.keys().contains(3) and not(sys.r2.keys().contains(5)))
  run pushFailureTest = recorded.then(push).then(forgeError).then(push).then(forgeError)
    .then(push).then(forgeError).expect(w.attempts == 3 and w.data.commitId == 10)
    .then(push).then(forgeError).then(finishWork)
    .expect(cp.phase == Ended(Failed) and cp.settlements == 1)
  run lostUploadTest = working.then(ended(Failed,false)).then(kill).then(stopped)
    .then(enqueue).then(send).then(transaction).then(retryableFailure)
    .expect(not(persisted) and durable and not(ready(w.io)))
    .then(send).then(transaction).then(writeR2).then(disconnect(true,false))
    .expect(persisted and not(w.io.ack) and durable)
    .then(reopen).expect(not(online)).then(renew).then(send).then(transaction).then(writeR2)
    .then(deliver).then(uploaded).then(checkpoint).then(destroy).then(storeResult)
    .then(enqueue).then(send).then(transaction).then(disconnect(true,false))
    .then(reconnect).expect(conn.lost and conn.pending)
    .then(send).then(transaction).then(deliver).expect(finished and objectStored and cp.settlements == 1)
  run noFileGapTest = init.then(obtain(1)).then(fetch).then(prepare).then(launch)
    .then(childCrash(true)).then(exhausted).then(stopped).then(uploaded).then(checkpoint)
    .then(finishWork).expect(ranNoFile and workEnded)
  run crashTest = working.then(output(true)).then(disconnect(true,false)).expect(g.leader and w.ws)
    .then(childCrash(true)).then(reconnect).expect(not(g.sameIdentity or g.groupSignal) and g.tools)
    .then(sweep).then(restartRun).expect(lifetimeSafe and g.resumes == 1)
  run toolTest = working.then(output(true)).then(disconnect(false,true))
    .expect(conn.socket and not(online)).then(elapse(2)).then(otherOutput).then(elapse(1))
    .then(status).then(detect).then(kill).expect(g.tools).then(sweep).then(restartRun)
    .expect(g.steered and g.resumes == 1 and w.ws).then(output(false)).expect(g.resumes == 0)
  run limitTest = working.then(hang).then(hang).then(hang).then(hang).then(hang)
    .expect(g.resumes == 5).then(elapse(3)).then(status).then(detect).then(kill).then(renew)
    .then(exhausted).then(stopped).then(uploadFile).then(uploaded).then(checkpoint)
    .then(finishWork).expect(attemptLimit and cp.phase == Ended(Failed))
  run resultBeatsStopTest = working.then(requestCancel).then(renew).then(honourStop)
    .then(toPublisher(Completed,false)).expect(cp.phase == Publishing)
    .then(buildCommit(9)).then(finishWork).expect(cp.phase == Ended(Completed))
  run cancelledWorkerTest = working.then(requestCancel).then(renew).then(honourStop)
    .then(kill).then(cancelledRun).then(stopped).then(uploadFile).then(uploaded)
    .then(checkpoint).then(finishWork).expect(not(w.ws) and persisted and cp.phase == Ended(Cancelled))
  run staleAgentTest = working.then(disconnect(false,true)).then(elapse(6)).then(supersede(2))
    .then(reconnect).expect(conn.lost).then(honourStop).then(kill).then(checkpoint)
    .then(destroy).expect(not(w.ws) and f.pushed == 0 and cp.latest.owner == 2)
  run offlineCompletionTest = working.then(disconnect(false,false)).then(ended(Completed,true))
    .then(kill).then(stopped).then(enqueue).expect(conn.pending and not(online))
    .then(elapse(6)).then(reconnect).then(send).then(transaction).then(deliver)
    .expect(cp.phase == Publishing)
  run duplicateTest = working.then(ended(Completed,true)).then(kill).then(stopped)
    .then(enqueue).then(send).then(transaction).then(elapse(1)).then(duplicate)
    .expect(replayEffect and cp.latest.deadline == 7).then(deliver)
    .then(uploadFile).then(uploaded).then(buildCommit(10))
    .then(enqueue).then(send).then(transaction).then(duplicate)
    .expect(replayEffect and cp.recorded.commitId == 10).then(deliver)
  run overlapTest = working.then(disconnect(false,false)).then(elapse(6))
    .then(obtain(2)).then(fetch).then(prepare).then(launch).expect(overlap and cp.latest.owner == 2)
  run expiredCancelTest = working.then(ended(Completed,true)).then(requestCancel)
    .then(elapse(6)).then(renew).expect(effectOfCancel and conn.lost)
  run ongoingTest = working.then(elapse(1)).then(output(false)).then(renew)
    .then(elapse(1)).then(output(false)).then(renew)
    .expect(cp.phase == Running and n == g.lastOutput and cp.latest.deadline == n+6)
  run interruptedCreateTest = init.then(obtain(1)).then(fetch).then(prepare)
    .then(disconnect(true,false)).then(reconnect).then(undoCreate).then(prepare)
    .then(launch).expect(lifetimeSafe and w.io.ran)
}
module TargetPR {
  import Journey(lifetime = 6, idleLimit = 3, workerIds = Set(1,2),
    target = { explicit: 0, baseBranch: 8, defaultBranch: 9, existing: true,
               originalDraft: true, questionDraft: false }).* from "./Journey"
  run targetDraftTest = init.then(startWork).then(toPublisher(Completed,true))
    .then(buildCommit(10)).then(reportHead).then(push).then(pushed).then(verify)
    .then(finishWork).expect(publishResult and f.draft and f.base == 8 and f.opened == 0)
}
module PriorQuestion {
  import Journey(lifetime = 6, idleLimit = 3, workerIds = Set(1,2),
    target = { explicit: 0, baseBranch: 0, defaultBranch: 9, existing: true,
               originalDraft: true, questionDraft: true }).* from "./Journey"
  run readyTest = init.then(startWork).then(toPublisher(Completed,false))
    .then(buildCommit(10)).then(verify).then(finishWork)
    .expect(publishResult and not(f.draft) and f.base == 9)
}
