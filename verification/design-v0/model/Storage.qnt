module Storage {
  import Transfer.* from "./Transfer"
  export Transfer.*
  // True adds the extra file-existence premise, false keeps the §5.9 gap.
  const alwaysFile: bool
  var receipt: Receipt
  action init = receipt' = initialIO
  action perform(e: IO): bool = all {
    enabledIO(receipt,e),
    not(e == Seal and alwaysFile and receipt.ran and not(receipt.file)),
    receipt' = applyIO(receipt,e)
  }
  action step = {
    nondet e = Set(Launch,Session,Seal,Authorise,Write,Ack,Accept,Interrupt).oneOf()
    perform(e)
  }
  invariant ackStored = receipt.ack implies receipt.object
  invariant finishStored = (receipt.accepted and receipt.file) implies receipt.object
  invariant agentStored = (alwaysFile and receipt.accepted and receipt.ran) implies receipt.object
  val launchedStored = (receipt.accepted and receipt.ran) implies receipt.object
  val gap = not(launchedStored)
  val persisted = receipt.accepted and receipt.object
}
