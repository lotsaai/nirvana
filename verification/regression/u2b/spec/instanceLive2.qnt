// instanceLive2: next scale for C15. One increment over instanceLive: three items and two losses.
module instanceLive2 {
  import props(
    SESSIONS = Set(1), MAX_SEQ = 3, PAYLOADS = Set(0), BATCH = 2, MAX_INFLIGHT = 2, CHAN_CAP = 3,
    DISCONNECTS = 1, CRASHES = 1, LOSSES = 2, LEASE_EVENTS = 1
  ).* from "./props"
}
