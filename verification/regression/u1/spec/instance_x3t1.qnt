// -*- mode: Bluespec; -*-
// U1 instance (S2-U17): three workers, sessions and leases, one task, for exhaustive bounded runs.
module instance_x3t1 {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2, 3),
    SESSION_IDS = Set(1, 2, 3),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 3,
    MAX_ATTEMPTS = 3,
  ).* from "./props"
}
