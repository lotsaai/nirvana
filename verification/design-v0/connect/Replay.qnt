// Attach explicit input labels to the reviewed Ledger transitions.
// Keep response codes and resulting state out of the command.
module Replay {
  import Ledger(workers = Set(1,2), ttl = 2, inputs = Set()).* from "../model/Ledger"
  type Command = Reset | Tick | Rpc({ op: Op, worker: int, token: int, delivered: bool })
  var command: Command
  action reset = all { init, command' = Reset }
  action advance = all { tick, command' = Tick }
  action invoke(o: Op, w: int, t: int, d: bool): bool = all {
    call(request(o,w,t),d),
    command' = Rpc({ op: o, worker: w, token: t, delivered: d })
  }
  run claimed = reset.then(invoke(Claim,1,0,true))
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
}
