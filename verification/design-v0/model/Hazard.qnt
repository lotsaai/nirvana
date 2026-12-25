// Directed witnesses run on the clean model and again with one transition mutated.
module ProtocolHazard {
  import Ledger(workers = Set(1,2), ttl = 2, sourceExecution = 0, targetJobPr = 0, inputs = Set()).* from "./Ledger"
  run claim = init.then(call(request(Claim,1,0),true))
  run start = claim.then(call(request(Start,1,2),true))
  run publish = start.then(call(request(Publish,1,2),true))
  run admissionTest = claim.then(call({ ...request(Start,1,2), acceptedAgent: false },true))
    .expect(malformed and not(job.latest.started) and job.phase == Leased)
    .then(call(request(Start,1,2),true)).expect(job.phase == Running and job.latest.started)
  run ownershipTest = claim.then(call(request(Finish,2,2),true)).expect(holderWrites and denied)
  run refusalTest = claim.then(tick).then(call({ ...request(Start,1,2), acceptedAgent: false },true)).expect(refusalFence and malformed)
  run socketTest = claim.then(call({ ...request(Start,1,2), socket: false },true)).expect(holderWrites and notConnected)
  run confirmationTest = publish.expect(confirmationOnly and job.latest.published == unpublished)
  pure val complete = { ...request(Finish,1,2), outcome: Completed, data: { ...blank,
    reason: Completed, origin: 3, harness: 1, session: 99, body: 5 } }
  run phaseTest = start.then(call(request(Upload,1,2),true)).then(call(complete,true))
    .expect(badTerminal and not(settled) and successRequiresPublication)
  run storageTest = publish.then(call(complete,true)).expect(badTerminal and not(settled) and successRequiresPublication)
  run cancelTest = publish.then(call(request(Cancel,0,0),true)).expect(job.phase == Publishing and job == before)
  run staleTest = claim.then(tick).then(tick).then(call(request(Claim,2,0),true))
    .then(call(request(Renew,1,2),true)).expect(stale and refusalFence)
  run recoveryTest = publish.then(tick).then(tick).then(call(request(Claim,2,0),true))
    .then(call({ ...request(Read,2,4), eid: 3 },true)).expect(answer.code == "ok" and renewOnly)
    .then(call({ ...request(Read,2,4), eid: 7 },true)).expect(denied and job == before)
  run unstartedPublishTest = publish.then(tick).then(tick).then(call(request(Claim,2,0),true))
    .then(call(request(Publish,2,4),true)).expect(badTerminal and not(job.latest.publishing))
  run repeatTest = claim.then(call(request(Finish,1,2),false)).then(call(request(Finish,1,2),true))
    .expect(replaySafe and answer.code == "ok" and not(settled))
  run conflictFinishTest = claim.then(call(request(Finish,1,2),true)).then(call(complete,true))
    .expect(answer.code == "ok" and before == job and job.phase == Ended(Failed))
  run unrecordedQuestionTest = publish.then(call(request(Upload,1,2),true))
    .then(call({ ...complete, outcome: InputRequired, data: { ...complete.data, reason: InputRequired,
      questionId: 1, branch: 0, commitId: 10, pr: 0 } },true)).expect(badTerminal and not(settled))
  run inventedAddressTest = publish.then(call(request(Upload,1,2),true))
    .then(call({ ...complete, data: { ...complete.data, branch: 1, pr: 1 } },true)).expect(badTerminal and not(settled))
  run earlyTest = claim.then(tick).then(call({ ...request(Start,1,2), valid: false },true))
    .expect(noEarlyExpiry and malformed and job.latest.deadline == 2)
  run pushStorageTest = publish.then(call(request(Pushed,1,2),true))
    .expect(badTerminal and job.latest.pushed == unpublished)
  run pushRecorded = publish.then(call(request(Upload,1,2),true)).then(call(request(Pushed,1,2),true))
  run pushConflictTest = pushRecorded.then(call({ ...request(Pushed,1,2), confirmation: { branch: 1, commitId: 11, pr: 0 } },true))
    .expect(badTerminal and job.latest.pushed.commitId == 10)
  run mismatchedVerificationTest =
    pushRecorded.then(call({ ...request(Published,1,2), confirmation: { branch: 1, commitId: 11, pr: 1 } },true))
    .expect(badTerminal and job.latest.pushed.commitId == 10 and job.latest.published == unpublished)
  run unverifiedFinishTest = pushRecorded.then(call(complete,true))
    .expect(badTerminal and not(settled))
}

module HazardOrders {
  import Dispatch.* from "./Dispatch"
  pure def spec(p: int,w: int): Spec = { priority: p, weight: w, required: Map() }
  pure val jobs = Map(1 -> spec(80,2), 2 -> spec(50,3), 3 -> spec(50,1),
    4 -> { ...spec(100,1), required: Map("gpu" -> Set("A")) })
  pure val offer: Bid = { worker: 1, capacity: 5, slots: 4, held: Set(), socket: true,
    tags: Map("os" -> Set("linux"), "type" -> Set("host"), "agents" -> Set("pi"), "arch" -> Set("arm64")) }
}
module DispatchHazard {
  import HazardOrders.*
  import Dispatch(catalog = jobs, offers = Set(offer), duration = 3, focus = { job: 4, worker: 1 }).*
  run heldOwnershipTest = init.then(acquire(offer,0,true))
    .then(acquire({ ...offer, worker: 2, held: Set(books.get(1).latest.eid) },3,true))
    .expect(reply == "no_such_execution" and books == previous)
  run blockingTest = init.then(acquire(offer,0,true)).expect(tx.targets == Set(1) and ordered)
  run tagsTest = init.then(acquire({ ...offer, slots: 1 },0,true)).expect(tx.targets == Set() and awards)
  run identifiersTest = init.then(acquire({ ...offer, slots: 5 },0,true))
    .expect(tx.targets == Set(1,2) and books.get(1).latest.eid < books.get(2).latest.token)
  run freshRetryTest = init.then(acquire(offer,0,false)).then(acquire(offer,1,true))
    .expect(tx.targets == Set(2,3) and gotAnswer and books.get(1) == previous.get(1) and awards)
}

module PipelineHazard {
  import Journey(lifetime = 6, idleLimit = 3, workerIds = Set(1,2),
    target = { explicit: 7, baseBranch: 8, defaultBranch: 9, existing: false,
               originalDraft: false, source: 0 }).* from "./Journey"
  run lateObjectTest = init.then(startWork).then(ended(Completed,true)).then(kill).then(stopped)
    .then(reportHead).then(enqueue).then(send).then(transaction)
    .expect(conn.wire == "r2" and mine and not(persisted))
    .then(elapse(6)).then(supersede(2))
    .expect(cp.latest.recovery.origin == w.id and not(mine) and w.io.authorised)
    .then(writeR2.fail())
  run detectTest = init.then(startWork).then(elapse(3)).then(detect).expect(g.stop == "hang" and timedOut)
  run sessionIsolationTest = init.then(startWork).then(toPublisher(Completed,true)).then(publisher)
    .then(childCrash(false)).then(any { exhausted, restartRun }).expect(failedRecovery and w.io.file)
  run offlineReportTest = init.then(startWork).then(ended(Completed,true)).then(kill).then(stopped)
    .then(enqueue).then(disconnect(true,false)).expect(durable and conn.pending and conn.msg.op == Publish)
  run workerPushTest = init.then(startWork).then(toPublisher(Completed,true)).then(buildCommit(10)).then(push)
    .expect(pushedByWorker and f.writer == 1)
  run publicationRetriesTest = init.then(startWork).then(toPublisher(Completed,true)).then(buildCommit(10))
    .then(4.reps(_ => push.then(any { forgeError(true), forgeError(false) })))
    .expect(attemptLimit and w.outcome == Failed and w.stage == "cleanup")
  run mergeResetTest = init.then(startWork).then(toPublisher(Completed,true)).then(buildCommit(10))
    .then(push).then(forgeError(true)).then(push).then(conflict(11)).then(buildCommit(12))
    .expect(w.attempts == 0 and w.data.commitId == 12)
  run pushReportOrderTest = init.then(startWork).then(toPublisher(Completed,true)).then(buildCommit(10))
    .then(push).then(pushed).then(enqueue)
    .expect(conn.msg.op == Pushed and not(f.pr) and cp.latest.pushed == unpublished)
  run lostGrantTest = init.then(issueClaim(1)).then(decideClaim(true)).then(retryClaim)
    .expect(conn.wire == "claim" and conn.award == noAward and cp.latest.owner == 1 and w.id == 0)
  run omittedDiffTest = init.then(startWork).then(endWith(Completed,true,true))
    .then(kill).then(stopped).then(reportHead).then(uploadFile)
    .then(disconnect(true,false)).then(elapse(6)).then(obtain(2)).then(fetch).then(recoverPush)
    .expect(rerunning and rerunOnlyIfUnavailable and sys.r2.keys().contains(3))
}

module TransportHazard {
  import Transport(timeout = 2, retries = 2, firstDelay = 1, lifetime = 4, pingEvery = 6, pongWait = 2).* from "./Transport"
  run backoffTest = init.then(begin(Report,31)).then(receive(503)).then(second).then(retry).expect(bounded)
  run slowCheckpointTest = init.then(begin(File,31)).then(second).then(progress).then(second)
    .expect(wire.phase == "waiting")
  run lostRequestTest = init.then(begin(Acquire,1)).then(receive(503)).then(second).then(retry)
    .then(receive(503)).then(second).then(second).then(retry).then(receive(503))
    .expect(wire.disposition == "abandon" and abandonedOnlyAfterRetries and not(wire.pending))
}

module ConnectionHazard {
  import Connection(period = 5, notifyDelay = 2, rate = 2, ids = Set(3,5,7)).* from "./Connection"
  run holding = init.then(open).then(tick).then(answer(Set(3,5),true))
  run reconfirmTest = holding.then(queue(3)).then(failLink(true)).then(open)
    .expect(heldBack and client.due == Set(3,5))
  run epochTest = holding.then(failLink(false)).then(open).then(notice(1,true))
    .expect(event == "ignore" and client.wakeAt < 0)
  run claimFenceTest = holding.then(failLink(true)).then(open).then(tick)
    .expect(confirmationFirst and not(claimed))
}

module QuestionHazard {
  import Questions(life = 3, people = Set(1,2)).* from "./Questions"
  pure val question = { ...request(Finish,1,2), outcome: InputRequired,
    data: { ...blank, origin: 3, session: 99, harness: 1, commitId: 42,
            reason: InputRequired, body: 100, questionId: 1 } }
  run asked = init.then(advance(true,request(Claim,1,0),0)).then(advance(true,request(Start,1,2),0))
    .then(advance(true,request(Publish,1,2),0)).then(advance(true,request(Upload,1,2),0))
    .then(advance(true,question,0))
  run singleReplyTest = asked.then(submit(Reply,0,7)).then(submit(Reply,0,8))
    .expect(oneReply and result.code == "answered" and thread == old)
  run narrowTest = asked.then(submit(Reply,0,7)).then(advance(false,{ ...request(Claim,2,0), agent: 2 },0))
    .expect(inherited and thread.child.phase == Queued)
  run atomicLinkTest = asked.then(submit(Reply,10,7)).expect(atomicReply and replyLink and inherited)
  run requestScopeTest = asked.then(submit(Reply,10,7)).then(submit(Reply,10,8))
    .expect(result.code == "refused" and thread == old)
}

module RegistryHazard {
  import Registry(targets = Set(0,10,20), supplied = Set(0,1,2)).* from "./Registry"
  run exclusiveTest = init.then(submit(10,0,true)).then(submit(10,0,true))
    .expect(singlePR and namesConflict and answer.code == "busy" and answer.id == 1)
  run keyPriorityTest = init.then(submit(10,1,false)).then(submit(10,1,true))
    .expect(keyFirst and answer.code == "repeat" and answer.id == 1)
  run changedTargetTest = init.then(submit(10,1,false)).then(submit(20,1,true))
    .expect(keyFirst and answer.code == "refused" and index == prev)
}

module ResumeHazard {
  import Protocol as P from "./Protocol"
  import Resume(life = 3, claimant = 2, replyId = 4, text = 7, agents = Set(1,2), files = Map(3 -> 99,4 -> 17),
    q = { origin: 3, session: 99, harness: 1, branch: 6,
          commitId: 42, reason: P::InputRequired, body: 100, pr: 1, questionId: 1 }).* from "./Resume"
  run workspace = init.then(advanceBranch(55)).then(acquire).then(createWorkspace)
  run commitTest = workspace.expect(local.tip == 55 and local.base == 42)
  run checkpointIdentityTest = workspace.then(read(2,4)).expect(refused and local.file == 0 and readAuth)
  run answerOnceTest = workspace.then(read(2,3)).then(restore(1)).then(answer)
    .then(crash).then(confirm).then(restore(1)).then(answer).expect(once and local.entries == List((4,7)))
}

module StorageHazard {
  import Storage.* from "./Storage"
  run sealed = init.then(perform(Launch)).then(perform(Session)).then(perform(Seal))
  run ackTest = sealed.then(perform(Authorise)).then(perform(Write)).then(perform(Ack))
    .expect(receipt.ack and ackStored)
  run unstoredTest = sealed.then(if (enabledIO(receipt,Accept)) perform(Accept) else perform(Interrupt))
    .expect(not(receipt.accepted) and finishStored and agentStored)
}

module UploadWindowHazard {
  import UploadWindow(ttl = 2).* from "./UploadWindow"
  run expiredStartTest = init.then(tick).then(tick).then(startUpload(1).fail())
  run streaming = init.then(startUpload(1)).then(tick)
  run directPutTest = streaming.then(tick).then(takeover).then(completeBytes)
    .expect(privateStaging and io.phase == Staged and io.displaced)
    .then(decide).expect(io.phase == Refused and io.visible == 0)
  run takeoverTest = streaming.then(tick).then(takeover).then(completeBytes).then(decide)
    .expect(stableHandoff and uninterrupted and io.phase == Refused and io.visible == 0)
  run overwriteTest = streaming.then(otherPut(2)).then(completeBytes).then(tick).then(tick)
    .then(takeover).then(decide).expect(io.visible == 2 and stableHandoff and receiptSound)
  run revivalTest = streaming.then(tick).then(renew).then(completeBytes)
    .expect(live(io) and gap).then(decide).expect(uninterrupted and io.phase == Refused)
    .then(retire).then(startUpload(2)).then(completeBytes).then(decide)
    .expect(io.phase == Accepted and io.visible == 2)
  run extendedTest = streaming.then(renew).then(tick).then(completeBytes).then(decide)
    .expect(io.phase == Accepted and io.visible == 1 and uninterrupted)
    .then(tick).then(takeover).then(retire).expect(io.visible == 1 and stableHandoff)
}

module SupervisorHazard {
  import Supervisor.* from "./Supervisor"
  run linked = init.then(plan).then(launch).then(linkChild)
  run running = linked.then(attach)
  run disconnectTest = init.then(plan).then(disconnect).then(launch.fail())
  run identityTest = linked.then(crash).then(restart).then(confirm)
    .expect(r.children == 1 and r.recorded == 0).then(plan.fail())
  run attachTest = linked.then(crash).then(restart).then(attach).expect(oneChild and r.recorded == 1)
  run cancelTest = running.then(beginCheck).then(cancel).then(finishCheck)
    .expect(cancellation and r.stop == Cancel)
  run reuseTest = running.then(cancel).then(inspect).then(signal).then(inspect)
    .then(exitChild).then(reuse).expect(r.observed == 1 and r.occupant == 2).then(signal.fail())
  run cleanupTest = running.then(cancel).then(exitChild).then(reap)
    .then(3.reps(_ => remove.then(removed(false)).expect(cleanupOrder and r.workspace)))
    .then(crash).then(restart).then(confirm).then(remove).then(removed(true)).then(report)
    .expect(cleanupOrder and r.reported)
  run questionTest = running.then(ask).then(exitChild).then(crash)
    .expect(questionRecovery and r.asked and not(r.saved))
    .then(restart).then(reap).then(confirm).then(plan).then(launch.fail())
  run recoverTest = running.then(ask).then(crash).then(restart).then(recover)
    .expect(questionRecovery and r.saved)
  run resumeTest = running.then(beginCheck).then(finishCheck).then(inspect).then(signal)
    .then(exitChild).then(reap).then(plan).then(launch).expect(oneChild and launchAuthority)
}
