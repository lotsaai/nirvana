// -*- mode: Bluespec; -*-
// U1 instance (S2-U17): every set with three members, for exhaustive bounded runs (owner's rule: at least 3).
module instance_x3 {
  import props(
    TASKS = Set(1, 2, 3),
    WORKERS = Set(1, 2, 3),
    SESSION_IDS = Set(1, 2, 3),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 3,
    MAX_ATTEMPTS = 3,
  ).* from "./props"
}
