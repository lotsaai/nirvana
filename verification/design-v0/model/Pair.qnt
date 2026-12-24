module Pair {
  import Protocol as P from "./Protocol"
  import Ledger(workers = Set(1,2), ttl = 2, sourceExecution = 0, targetJobPr = 0,
    inputs = Set(P::request(P::Claim,1,0),P::request(P::Start,1,2),P::request(P::Finish,1,2),
      P::request(P::Claim,2,0),P::request(P::Renew,1,2),
      { ...P::request(P::Start,1,2), acceptedAgent: false },
      { ...P::request(P::Finish,1,2), socket: false },
      { ...P::request(P::Finish,2,2), valid: false })).* from "./Ledger"
}

module ExistingPR {
  import Ledger(workers = Set(1), ttl = 2, sourceExecution = 0, targetJobPr = 7, inputs = Set()).* from "./Ledger"
  action finish(pr: int): bool = call({ ...request(Finish,1,2), outcome: Completed,
    data: { ...blank, reason: Completed, origin: 3, session: 99, harness: 1, body: 100, branch: 8, pr: pr } },true)
  run unchangedTargetTest = init.then(call(request(Claim,1,0),true)).then(call(request(Start,1,2),true))
    .then(call(request(Publish,1,2),true)).then(call(request(Upload,1,2),true))
    .then(finish(8)).expect(answer.code == "bad_request" and job.phase == Publishing)
    .then(finish(7)).expect(job.phase == Ended(Completed) and job.finalData.pr == 7 and safeApi)
}
