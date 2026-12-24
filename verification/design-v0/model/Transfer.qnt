// Projection of the durable upload/finish path for one execution.
// The worker may run and then fail before a session/file exists.
module Transfer {
  type Receipt = { ran: bool, session: bool, file: bool, ended: bool, authorised: bool,
                   object: bool, ack: bool, accepted: bool }
  type IO = Launch | Session | Seal | Authorise | Write | Ack | Accept | Interrupt
  pure val initialIO: Receipt = {
    ran: false, session: false, file: false, ended: false, authorised: false,
    object: false, ack: false, accepted: false
  }
  pure def ready(s: Receipt): bool = s.ended and (not(s.file) or s.ack)
  pure def enabledIO(s: Receipt,e: IO): bool = match e {
    | Launch => not(s.ended) and not(s.ran)
    | Session => s.ran and not(s.ended)
    | Seal => not(s.ended)
    | Authorise => s.ended and s.file
    | Write => s.authorised
    | Ack => s.object
    | Accept => ready(s)
    | Interrupt => true
  }
  pure def applyIO(s: Receipt,e: IO): Receipt = match e {
    | Launch => { ...s, ran: true }
    | Session => { ...s, session: true, file: true }
    | Seal => { ...s, ended: true }
    | Authorise => { ...s, authorised: true }
    | Write => { ...s, object: true }
    | Ack => { ...s, ack: true }
    | Accept => { ...s, accepted: true }
    | Interrupt => { ...s, authorised: false }
  }
}
