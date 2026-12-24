module Storage {
  import Transfer.* from "./Transfer"
  export Transfer.*
  var receipt: Receipt
  action init = receipt' = initialIO
  action perform(e: IO): bool = all {
    enabledIO(receipt,e),
    receipt' = applyIO(receipt,e)
  }
  action step = {
    nondet e = Set(Launch,Session,Seal,Authorise,Write,Ack,Accept,Interrupt).oneOf()
    perform(e)
  }
  invariant ackStored = receipt.ack implies receipt.object
  invariant finishStored = (receipt.accepted and receipt.file) implies receipt.object
  invariant agentStored = (receipt.accepted and receipt.session) implies receipt.object
  val preSessionFailure = receipt.accepted and receipt.ran and not(receipt.session or receipt.object)
  val persisted = receipt.accepted and receipt.object
}
