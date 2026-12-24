module Uploads {
  import Storage.* from "./Storage"
  run preSessionTest = init.then(perform(Launch)).then(perform(Seal)).then(perform(Accept)).expect(preSessionFailure)
  run retryTest = init.then(perform(Launch)).then(perform(Session)).then(perform(Seal))
    .then(perform(Authorise)).then(perform(Interrupt)).expect(not(ready(receipt)))
    .then(perform(Authorise)).then(perform(Write)).then(perform(Interrupt))
    .expect(not(ready(receipt)) and receipt.object)
    .then(perform(Authorise)).then(perform(Write)).then(perform(Ack)).then(perform(Accept))
    .expect(persisted and receipt.session and agentStored)
}
