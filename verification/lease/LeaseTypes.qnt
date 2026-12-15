// The vocabulary shared by the abstract spec, the protocol and the guards.
module LeaseTypes {
  type Status = Queued | Leased | Done | Failed | Cancelled
  type Lease = { id: int, task: str, worker: str, att: int, released: bool, expired: bool }
  type Session = { id: int, task: str, worker: str, lease: int, att: int, open: bool }
  type Kind = WriteK | ResultK
  type Msg = { kind: Kind, sid: int, lease: int, from: str, seq: int, ok: bool }   // ok: a result completed (else it failed)
  type Stored = { task: str, att: int, sid: int, seq: int, kind: Kind, ok: bool }
  type Nack = { to: str, lease: int }
  type World = {
    st: str -> Status, att: str -> int,                  // nirvanad's tasks table
    leases: Set[Lease], sessions: Set[Session], nextId: int,
    stored: List[Stored],                                // accepted writes, in order
    msgs: Set[Msg], nacks: Set[Nack],                    // the network
    belief: str -> Set[int], pending: str -> Set[int],   // per worker: leases it thinks it holds, results it queued
    discarded: Set[Nack],                                // results a worker dropped
    expiries: int, crashes: int, rogue: int
  }
  pure def active(l: Lease): bool = not(l.released) and not(l.expired)
}
