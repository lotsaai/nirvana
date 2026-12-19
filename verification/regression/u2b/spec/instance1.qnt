// instance1: the minimum instance for the safety clauses C12, C13, C14 and C17.
// One session: every hazard of this unit is a per-session ordering fault.
// EVENT_IDS with two ids: two items (an event then the result) are the fewest that make a gap (C12), an ack past a gap or on
//   send (C13), an early close (C14) and a cancel with a queued result (C17) distinguishable.
// BATCH 2, MAX_INFLIGHT 2: two batches in flight at once (W_TwoBatchesInFlight) and a batch of two.
// CHAN_CAP 3: a hello_ok, an ack and a cancel can be in flight together.
// DISCONNECTS 1, CRASHES 1, LOSSES 1: one of each fault reaches a resend after a lost ack (C12, C13) and a
//   reconnect; LEASE_EVENTS 2: an expiry followed by a cancel or sweep (C13 exception, C17).
module instance1 {
  import props(
    SESSIONS = Set(1), EVENT_IDS = Set(1, 2), PAYLOADS = Set(0, 1), BATCH = 2, MAX_INFLIGHT = 2, CHAN_CAP = 3,
    DISCONNECTS = 1, CRASHES = 1, LOSSES = 1, LEASE_EVENTS = 2
  ).* from "./props"
}
