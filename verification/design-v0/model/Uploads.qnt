module Uploads {
  import Storage(alwaysFile = false).* from "./Storage"
  run noFileTest = init.then(perform(Launch)).then(perform(Seal)).then(perform(Accept)).expect(gap)
  run retryTest = init.then(perform(Launch)).then(perform(Session)).then(perform(Seal))
    .then(perform(Authorise)).then(perform(Interrupt)).expect(not(ready(receipt)))
    .then(perform(Authorise)).then(perform(Write)).then(perform(Interrupt))
    .expect(not(ready(receipt)) and receipt.object)
    .then(perform(Authorise)).then(perform(Write)).then(perform(Ack)).then(perform(Accept))
    .expect(persisted and launchedStored)
}
