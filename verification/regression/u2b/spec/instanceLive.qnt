// instanceLive: the minimum instance for C15 (one session, so "some session" fairness is per-session fairness).
// two event ids with BATCH 2: a batch can carry both items; LOSSES 1: one lost reply, which a run without the
// stall rewind never recovers from (the C15 weakened variant); DISCONNECTS 1, CRASHES 1: a reconnect and a
// restart inside the premise; LEASE_EVENTS 1: a run that loses its lease falls outside the premise.
// PAYLOADS has one value: payloads play no part in progress.
module instanceLive {
  import props(
    SESSIONS = Set(1), EVENT_IDS = Set(1, 2), PAYLOADS = Set(0), BATCH = 2, MAX_INFLIGHT = 2, CHAN_CAP = 3,
    DISCONNECTS = 1, CRASHES = 1, LOSSES = 1, LEASE_EVENTS = 1
  ).* from "./props"
}
