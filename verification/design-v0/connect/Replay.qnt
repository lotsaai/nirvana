// Attach explicit input labels to the reviewed Ledger transitions.
// Keep response codes and resulting state out of the command.
module Replay {
  import Ledger(workers = Set(1,2), ttl = 2, sourceExecution = 0, targetJobPr = 0, inputs = Set()).* from "../model/Ledger"
  type Command = Reset | Tick | Rpc({ op: Op, worker: int, token: int, delivered: bool, variant: str })
  var command: Command
  action reset = all { init, command' = Reset }
  action advance = all { tick, command' = Tick }
  action probe(o: Op,w: int,t: int,d: bool,v: str): bool = {
    val base = request(o,w,t)
    val r = if (Set("completed","verified").contains(v)) { ...base, outcome: Completed,
      data: { ...blank, body: 12, origin: completedOrigin(job,t+1), harness: 1, session: 99,
        reason: Completed, branch: if (v == "completed") 0 else 1, pr: if (v == "completed") 0 else 1,
        commitId: if (v == "completed") 0 else 10 } }
      else if (v == "cancelled") { ...base, outcome: Cancelled }
      else if (v == "pushedQuestion") { ...base, outcome: InputRequired,
        data: { branch: 1, commitId: 10, origin: t+1, session: 99, harness: 1, body: 11, reason: InputRequired, questionId: 1, pr: 1 } }
      else if (v == "question") { ...base, outcome: InputRequired,
        data: { branch: 0, commitId: 42, origin: t+1, session: 99, harness: 1, body: 11, reason: InputRequired, questionId: 1, pr: 0 } }
      else if (v == "wrongAgent") { ...base, acceptedAgent: false }
      else if (v == "offline") { ...base, socket: false }
      else if (v == "badSlots" or v == "noTags") { ...base, valid: false }
      else if (v == "previous") { ...base, eid: 3 }
      else if (v == "mismatch") { ...base, confirmation: { branch: 1, commitId: 11, pr: if (o == Pushed) 0 else 1 } }
      else if (v == "extra") { ...base, confirmation: { branch: 1, commitId: 10, pr: 1 } }
      else base
    all { call(r,d), command' = Rpc({ op: o, worker: w, token: t, delivered: d, variant: v }) }
  }
  action invoke(o: Op, w: int, t: int, d: bool): bool = probe(o,w,t,d,"")
  action holder(o: Op): bool = invoke(o,job.latest.owner,job.latest.token,true)
  action finish(v: str): bool = probe(Finish,job.latest.owner,job.latest.token,true,v)
  // --mbt varies ownership, time, operation order and retry content. No
  // generated command reads the implementation or selects an expected reply.
  action publicationRequest = {
    nondet op = Set(Pushed,Published).oneOf()
    nondet mode = Set("offline","mismatch","").oneOf()
    nondet a = rows(job).indices().oneOf()
    val attempt = rows(job)[a]
    probe(op,attempt.owner,attempt.token,true,mode)
  }
  action explore = {
    nondet delivered = Bool.oneOf()
    nondet who = Set(1,2).oneOf()
    nondet o = Set(Start,Renew,Upload,Read,Publish,Pushed,Published,Inspect,Cancel,Delete,Finish).oneOf()
    nondet reason = Set("completed","cancelled","question","").oneOf()
    if (job.latest.token == 0) invoke(Claim,who,0,delivered)
    else any { publicationRequest, advance, invoke(Claim,who,0,delivered), invoke(o,who,job.latest.token,true),
      holder(o), finish(reason), probe(Start,who,job.latest.token,true,"wrongAgent") }
  }
  // Keep long-running traces independent of the first malformed finish.
  action traffic = {
    nondet who = Set(1,2).oneOf()
    nondet o = Set(Start,Renew,Upload,Read,Publish,Pushed,Published,Inspect,Delete).oneOf()
    if (job.latest.token == 0) invoke(Claim,who,0,true)
    else any { publicationRequest, advance, invoke(Claim,who,0,true), invoke(o,who,job.latest.token,true),
      holder(o), probe(Start,who,job.latest.token,true,"wrongAgent") }
  }
  action publishTraffic = {
    nondet who = Set(1,2).oneOf()
    if (job.phase == Queued) invoke(Claim,who,0,true)
    else if (job.phase == Leased) holder(Start)
    else if (job.phase == Running) any { holder(Renew), holder(Publish), advance }
    else if (job.phase == Publishing) any { advance, invoke(Claim,who,0,true), holder(Upload), holder(Pushed),
      holder(Published), finish("verified"),
      probe(Published,job.latest.owner,job.latest.token,true,"mismatch") }
    else holder(Inspect)
  }
  run claimed = reset.then(invoke(Claim,1,0,true))
  run independentClaimTest = reset.then(invoke(Claim,1,0,false))
    .expect(granted and not(received)).then(invoke(Claim,1,0,true))
    .expect(answer.code == "empty" and job == before)
    .then(advance).then(advance).then(invoke(Claim,1,0,true))
    .expect(granted and job.latest.token == 4 and job.prior.head().release == Reassigned)
  run deadline = claimed.then(invoke(Start,1,2,true)).then(advance).then(advance)
    .expect(job.phase == Running and now == job.latest.deadline)
  run renewFirstTest = deadline.then(invoke(Renew,1,2,true)).then(invoke(Claim,2,0,true))
    .expect(answer.code == "empty" and job.phase == Running and safeApi)
  run claimFirstTest = deadline.then(invoke(Claim,2,0,true))
    .then(invoke(Renew,1,2,true)).expect(stale)
    .then(invoke(Finish,1,2,true)).expect(stale and job.settlements == 0 and safeApi)
  run lostFinishTest = claimed.then(invoke(Finish,1,2,false)).expect(settled and not(received))
    .then(invoke(Finish,1,2,true)).expect(received and not(settled) and safeApi)
  run startedRetryTest = claimed.then(invoke(Start,1,2,true))
    .then(invoke(Finish,1,2,false)).expect(settled and not(received))
    .then(invoke(Finish,1,2,true)).expect(received and not(settled) and safeApi)
  run publicationTest = claimed.then(advance).then(invoke(Start,1,2,true))
    .expect(job.latest.deadline == 3)
    .then(advance).then(invoke(Publish,1,2,true))
    .expect(job.latest.deadline == 4 and job.latest.published == unpublished)
    .then(holder(Upload)).then(advance).then(invoke(Pushed,1,2,false))
    .expect(job.latest.pushed.pr == 0 and job.latest.pushed.commitId == 10 and job.latest.published == unpublished)
    .then(holder(Pushed)).then(invoke(Published,1,2,false))
    .then(invoke(Published,1,2,true))
    .expect(job.latest.deadline == 5 and job.latest.published.pr == 1 and job.settlements == 0)
  run earlyConfirmationTest = claimed.then(holder(Start)).then(advance)
    .then(holder(Published)).expect(badTerminal and job.latest.published == unpublished)
  run earlyPushTest = claimed.then(holder(Start)).then(advance)
    .then(holder(Pushed)).expect(badTerminal and job.latest.pushed == unpublished)
  run confirmationBeforePushTest = claimed.then(holder(Start)).then(holder(Publish)).then(holder(Upload)).then(advance)
    .then(holder(Published)).expect(badTerminal and job.latest.published == unpublished)
  run pushWithoutCheckpointTest = claimed.then(holder(Start)).then(holder(Publish)).then(advance)
    .then(holder(Pushed)).expect(badTerminal and job.latest.pushed == unpublished)
  run checkpointWithoutPublicationTest = claimed.then(holder(Start)).then(advance).then(holder(Upload))
    .expect(renewOnly and objects.contains(3) and job.phase == Running)
    .then(holder(Inspect)).expect(transcript == 3)
  run refusedRenewalTest = claimed.then(advance).then(invoke(Publish,1,2,true))
    .expect(badTerminal and job.latest.deadline == 3 and not(job.latest.publishing))
  run guardsTest = claimed.then(advance)
    .then(probe(Claim,2,0,true,"badSlots")).expect(malformed)
    .then(probe(Claim,2,0,true,"noTags")).expect(malformed)
    .then(invoke(Start,2,2,true)).expect(denied)
    .then(probe(Start,1,2,true,"wrongAgent")).expect(malformed and refusalFence)
    .then(advance).then(finish("cancelled")).expect(badTerminal and refusalFence)
    .then(probe(Renew,1,2,true,"offline")).expect(notConnected and job == before)
  run expiryTest = deadline.then(holder(Start)).expect(expired)
    .then(holder(Inspect)).then(holder(Renew)).then(holder(Delete)).expect(answer.code == "denied")
  run cancelTest = claimed.then(holder(Start)).then(holder(Cancel)).then(holder(Renew))
    .then(finish("cancelled")).expect(cancelled and settled)
  run delayedStartTest = claimed.then(holder(Cancel)).then(advance).then(holder(Start))
    .expect(answer.code == "cancelling" and job.phase == Cancelling and job.latest.started and job.latest.deadline == 3)
    .then(holder(Publish)).expect(job.phase == Publishing)
  run cancelBeforeStartTest = claimed.then(holder(Cancel)).then(holder(Publish))
    .expect(badTerminal and job.phase == Cancelling and not(job.latest.started))
    .then(finish("cancelled")).expect(cancelled and settled)
  run deleteTest = reset.then(invoke(Delete,1,0,true)).then(invoke(Inspect,1,0,true)).expect(answer.code == "absent")
  run earlyFinishTest = claimed.then(finish("completed")).expect(badTerminal and not(settled))
    .then(holder(Start)).then(holder(Upload)).then(finish("question")).expect(badTerminal and not(settled))
    .then(holder(Cancel)).then(finish("completed")).expect(badTerminal and not(settled))
  run missingFileTest = claimed.then(holder(Start)).then(holder(Publish))
    .then(finish("completed")).expect(badTerminal and not(settled))
    .then(finish("question")).expect(badTerminal and not(settled))
  run lateCancelTest = claimed.then(holder(Start)).then(holder(Cancel)).then(holder(Publish))
    .then(holder(Cancel)).expect(job.phase == Publishing and answer.code == "unchanged")
    .then(holder(Upload)).then(finish("completed")).expect(settled and job.phase == Ended(Completed))
  run extraPayloadTest = claimed.then(holder(Start)).then(advance)
    .then(probe(Publish,1,2,true,"extra")).expect(malformed and job == before)
  run completeTest = claimed.then(holder(Start)).then(advance).then(holder(Publish)).then(holder(Upload))
    .then(finish("completed")).then(advance).then(finish("completed"))
    .expect(answer.code == "ok" and job.phase == Ended(Completed) and before == job)
    .then(holder(Finish)).expect(answer.code == "ok" and job == before)
  run missingPushTest = claimed.then(holder(Start)).then(holder(Publish)).then(holder(Upload))
    .then(finish("verified")).expect(badTerminal and not(settled))
    .then(finish("pushedQuestion")).expect(badTerminal and not(settled))
    .then(holder(Pushed)).then(holder(Published)).then(finish("pushedQuestion"))
    .expect(settled and job.comment and job.finalData.branch == 1 and job.finalData.commitId == 10)
  run afterFailureTest = claimed.then(holder(Finish)).expect(settled)
    .then(probe(Start,1,2,true,"wrongAgent")).expect(malformed and job == before)
    .then(holder(Start)).expect(answer.code == "ok" and job == before)
    .then(holder(Publish)).expect(badTerminal and job == before)
    .then(holder(Pushed)).expect(stale and job == before)
    .then(holder(Published)).expect(stale and job == before)
  run questionTest = claimed.then(holder(Start)).then(holder(Publish)).then(holder(Upload)).then(finish("question"))
    .then(advance).then(finish("question")).expect(job.comment and answer.code == "ok" and replaySafe)
    .then(finish("completed")).expect(job.comment and answer.code == "ok" and job == before)
  run fallbackTest = claimed.then(holder(Start)).then(holder(Upload)).then(advance).then(advance)
    .then(invoke(Claim,2,0,true)).then(probe(Read,2,4,true,"previous")).expect(denied)
    .then(holder(Inspect)).then(holder(Finish)).expect(settled)
  run rerunTest = claimed.then(holder(Start)).then(holder(Publish)).then(advance).then(advance)
    .then(invoke(Claim,2,0,true)).expect(job.latest.recovery.origin == 3 and not(objects.contains(3)))
    .then(holder(Publish)).expect(badTerminal and not(job.latest.started))
    .then(holder(Start)).expect(job.phase == Running).then(holder(Publish))
    .then(probe(Read,2,4,true,"previous")).expect(denied).then(holder(Upload))
    .then(finish("completed")).expect(settled and job.finalData.origin == 5)
  run wrongCheckpointTest = claimed.then(holder(Start)).then(holder(Publish)).then(advance).then(advance)
    .then(invoke(Claim,2,0,true)).then(holder(Upload)).then(finish("question"))
    .expect(badTerminal and objects == Set(5) and not(settled))
  run confirmedTakeoverTest = claimed.then(holder(Start)).then(holder(Publish)).then(holder(Upload))
    .then(holder(Pushed)).then(holder(Published)).then(advance).then(advance).then(invoke(Claim,2,0,true))
    .then(finish("verified")).expect(settled and job.finalData.origin == 3 and objects == Set(3))
  run takeoverTest = claimed.then(holder(Start)).then(holder(Publish)).then(holder(Upload)).then(holder(Pushed))
    .then(advance).then(advance).then(invoke(Claim,2,0,true))
    .expect(job.latest.recovery.origin == 3 and job.latest.pushed.commitId == 10)
    .then(advance).then(probe(Read,2,4,true,"previous")).expect(renewOnly and answer.code == "ok")
    .then(holder(Published)).then(probe(Published,2,4,true,"mismatch")).expect(badTerminal)
    .then(finish("verified")).expect(settled and job.finalData.pr == 1 and job.finalData.origin == 3)
}
