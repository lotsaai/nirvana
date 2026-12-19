// instance2: next scale for the safety clauses. One increment over instance1: a second session (two sessions
// share one connection, its replies and the cancel frames), with CHAN_CAP 4 and LOSSES 2 so both sessions can
// have frames in flight and lose one each.
module instance2 {
  import props(
    SESSIONS = Set(1, 2), EVENT_IDS = Set(1, 2), PAYLOADS = Set(0, 1), BATCH = 2, MAX_INFLIGHT = 2, CHAN_CAP = 4,
    DISCONNECTS = 1, CRASHES = 1, LOSSES = 2, LEASE_EVENTS = 2
  ).* from "./props"
}
