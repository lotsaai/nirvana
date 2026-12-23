module Conversation {
  import Questions(life = 3, people = Set(1,2)).* from "./Questions"
  pure def ask(branch: int): Request = { ...request(Finish,1,2), outcome: InputRequired,
    data: { ...blank, origin: 3, session: 99, harness: 1, branch: branch,
            commitId: 42, reason: InputRequired, body: 100 } }
  action parentOp(op: Op): bool = advance(true,request(op,1,2),0)
  action childOp(op: Op): bool = advance(false,request(op,2,thread.child.latest.token),time)
  action dialogue = if (not(thread.parent.comment)) {
    if (thread.parent.phase == Queued) parentOp(Claim)
    else if (thread.parent.phase == Leased) parentOp(Start)
    else if (thread.parent.phase == Running) parentOp(Publish)
    else advance(true,ask(8),0)
  } else step
  run parentPublishing = init.then(advance(true,request(Claim,1,0),0))
    .then(parentOp(Start)).then(parentOp(Publish))
  run asked = parentPublishing.then(advance(true,ask(8),0))
    .expect(thread.parent.comment and thread.parent.phase == Ended(InputRequired))
  run answered = asked.then(submit(Reply,10,31)).expect(atomicReply and replyLink and inherited)
  run keyTest = answered.then(submit(Reply,10,32)).expect(result.code == "repeat" and keyed)
    .then(submit(Reply,11,33)).expect(result.code == "answered" and thread == old)
    .then(submit(Again,0,0)).expect(result.code == "ineligible")
    .then(submit(Reserve,0,0)).expect(result.code == "busy" and result.id == thread.childId)
  run deleteResumeTest = answered.then(childOp(Delete)).expect(thread.childId == 0)
    .then(submit(Again,10,0)).expect(reissued and result.code == "created" and inherited)
  run retryTest = answered.then(childOp(Claim)).then(childOp(Finish))
    .then(submit(Again,0,0)).expect(reissued and inherited and thread.replyText == 31)
    .then(childOp(Cancel)).then(submit(Again,0,0)).expect(thread.births == 3 and resumeRule)
    .then(childOp(Claim)).then(advance(false,
      { ...request(Finish,2,thread.child.latest.token), outcome: Completed },0))
    .then(submit(Again,0,0)).expect(result.code == "ineligible")
  run otherPrTest = asked.then(submit(Reserve,0,0))
    .then(submit(Reply,0,7)).expect(result.code == "busy" and thread.replies == 0)
    .then(submit(Clear,0,0)).then(submit(Reply,0,7)).expect(prExclusive and issued)
  run noPrTest = parentPublishing.then(advance(true,ask(0),0)).then(submit(Reply,0,7))
    .then(childOp(Claim)).expect(thread.base == 42 and thread.branch == 0 and inherited)
    .expect(respond(thread.child,{ ...request(Read,2,thread.child.latest.token), eid: 3 },0).code == "ok")
    .expect(respond(thread.child,{ ...request(Read,1,thread.child.latest.token), eid: 3 },0).code == "no_such_execution")
    .expect(respond(thread.child,{ ...request(Read,2,thread.child.latest.token), eid: 4 },0).code == "no_such_execution")
    .expect(respond(thread.child,{ ...request(Read,2,thread.child.latest.token), eid: 3 },3).code == "lease_expired")
}
