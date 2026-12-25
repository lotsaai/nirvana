module Conversation {
  import Questions(life = 3, people = Set(1,2)).* from "./Questions"
  pure def ask(branch: int): Request = { ...request(Finish,1,2), outcome: InputRequired,
    data: { ...blank, origin: 3, session: 99, harness: 1, branch: branch,
            commitId: 42, reason: InputRequired, body: 100, questionId: 1, pr: if (branch == 0) 0 else 1 } }
  action parentOp(op: Op): bool = advance(true,request(op,1,2),0)
  action childOp(op: Op): bool = advance(false,request(op,2,thread.child.latest.token),time)
  action pushQuestion =
    advance(true,{ ...request(Pushed,1,2), confirmation: { branch: 8, commitId: 42, pr: 0 } },0)
  action confirmQuestion =
    advance(true,{ ...request(Published,1,2), confirmation: { branch: 8, commitId: 42, pr: 1 } },0)
  val publishedQuestion = thread.parent.comment and thread.parent.finalData.branch != 0 and
    thread.parent.finalData.pr != 0 and thread.parent.latest.published != unpublished
  val publishedCompletion = thread.parent.phase == Ended(Completed) and thread.parent.latest.published != unpublished
  val contested = publishedQuestion and result.code == "busy" and method == Reply
  val inheritedPr = publishedQuestion and occupied(thread) and thread.child.targetPr == thread.parent.finalData.pr
  action dialogue = if (thread.parent.comment) step else {
    val op = nextReport(thread.parent,thread.objects)
    if (op == Pushed) pushQuestion
    else if (op == Published) confirmQuestion
    else if (op == Finish) advance(true,ask(8),0)
    else parentOp(op)
  }
  run started = init.then(advance(true,request(Claim,1,0),0)).then(parentOp(Start))
  run asked = started.then(parentOp(Publish)).then(parentOp(Upload)).then(pushQuestion).then(confirmQuestion)
    .then(advance(true,ask(8),0))
    .expect(thread.parent.comment and thread.parent.phase == Ended(InputRequired))
  run answered = asked.then(submit(Reply,10,31)).expect(atomicReply and replyLink and inherited)
  run harnessTest = answered.then(advance(false,{ ...request(Claim,2,0), agent: 2 },0))
    .expect(thread.child.phase == Queued and thread.childAgents == Set(1))
    .then(childOp(Claim)).then(advance(false,{ ...request(Start,2,thread.child.latest.token), agent: 2 },0))
    .expect(thread.child.phase == Leased and not(thread.child.latest.started))
    .then(childOp(Start)).expect(thread.child.phase == Running and thread.child.latest.agent == 1)
  run dualReadTest = answered.then(childOp(Claim)).then(childOp(Start)).then(childOp(Publish)).then(childOp(Upload))
    .then(advance(false,request(Claim,1,0),3)).expect(thread.child.latest.recovery.origin != thread.child.source)
    .expect(respond(thread.child,{ ...request(Read,1,thread.child.latest.token), eid: thread.child.source },3).code == "ok")
    .expect(respond(thread.child,{ ...request(Read,1,thread.child.latest.token), eid: thread.child.latest.recovery.origin },3).code == "ok")
    .expect(respond(thread.child,request(Read,1,thread.child.latest.token),3).code == "no_such_execution")
  run secondQuestionTest = answered.then(childOp(Claim)).then(childOp(Start)).then(childOp(Publish)).then(childOp(Upload))
    .then(advance(false,{ ...request(Finish,2,thread.child.latest.token), outcome: InputRequired,
      data: { ...ask(8).data, origin: thread.child.latest.eid, body: 101 } },0))
    .then(followUp).expect(thread.parent.source == 3 and thread.replies == 0)
    .then(submit(Reply,10,31)).expect(result.code == "refused" and thread == old and thread.childId == 0)
    .then(submit(Reply,12,34)).expect(atomicReply and inherited and thread.child.source == thread.parent.latest.eid)
  run keyTest = answered.then(submit(Reply,10,31)).expect(result.code == "repeat" and keyed and result.id == thread.childId)
    .then(submit(Reply,10,31)).expect(result.code == "repeat" and keyed and result.id == thread.childId)
    .then(submit(Reply,10,32)).expect(result.code == "refused" and thread == old)
    .then(submit(Again,10,0)).expect(result.code == "refused" and thread == old)
    .then(submit(Reply,11,33)).expect(result.code == "answered" and thread == old)
    .then(submit(Again,0,0)).expect(result.code == "ineligible")
    .then(submit(Reserve,0,0)).expect(result.code == "busy" and result.id == thread.childId)
  run deleteResumeTest = answered.then(childOp(Delete)).expect(thread.childId == 0)
    .then(submit(Again,11,0)).expect(reissued and result.code == "created" and inherited)
  run retryTest = answered.then(childOp(Claim)).then(childOp(Finish))
    .then(submit(Again,0,0)).expect(reissued and inherited and thread.replyText == 31)
    .then(childOp(Cancel)).then(submit(Again,0,0)).expect(thread.births == 3 and resumeRule)
    .then(childOp(Claim)).then(childOp(Start)).then(childOp(Publish)).then(childOp(Upload)).then(advance(false,
      { ...request(Finish,2,thread.child.latest.token), outcome: Completed,
        data: { ...blank, origin: thread.child.latest.eid, reason: Completed, session: 99, harness: 1, body: 200,
          branch: thread.branch, pr: thread.child.targetPr } },0))
    .expect(thread.child.phase == Ended(Completed))
    .then(submit(Again,0,0)).expect(result.code == "ineligible")
  run otherPrTest = asked.then(submit(Reserve,0,0))
    .then(submit(Reply,0,7)).expect(contested and thread.replies == 0)
    .then(submit(Clear,0,0)).then(submit(Reply,0,7)).expect(prExclusive and issued and inheritedPr)
    .then(childOp(Cancel)).then(submit(Reserve,0,0))
    .then(submit(Again,0,7)).expect(result.code == "busy" and resumeRule and thread == old)
    .then(submit(Clear,0,0)).then(submit(Again,0,7)).expect(reissued and inheritedPr)
  run noPrTest = started.then(parentOp(Publish)).then(parentOp(Upload)).then(advance(true,ask(0),0)).then(submit(Reply,0,7))
    .then(childOp(Claim)).expect(thread.base == 42 and thread.branch == 0 and inherited)
    .expect(respond(thread.child,{ ...request(Read,2,thread.child.latest.token), eid: 3 },0).code == "ok")
    .expect(respond(thread.child,{ ...request(Read,1,thread.child.latest.token), eid: 3 },0).code == "no_such_execution")
    .expect(respond(thread.child,{ ...request(Read,2,thread.child.latest.token), eid: 4 },0).code == "no_such_execution")
    .expect(respond(thread.child,{ ...request(Read,2,thread.child.latest.token), eid: 3 },3).code == "lease_expired")
}
