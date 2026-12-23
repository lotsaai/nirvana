module Pair {
  import Protocol as P from "./Protocol"
  import Ledger(workers = Set(1,2), ttl = 2,
    inputs = Set(P::request(P::Claim,1,0),P::request(P::Start,1,2),P::request(P::Finish,1,2),
      P::request(P::Claim,2,0),P::request(P::Renew,1,2),
      { ...P::request(P::Start,1,2), acceptedAgent: false },
      { ...P::request(P::Finish,1,2), socket: false },
      { ...P::request(P::Finish,2,2), valid: false })).* from "./Ledger"
}
