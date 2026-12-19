// -*- mode: Bluespec; -*-
// U1 instance (S2-U17): three workers (S6-U04 workers3).
module instance_workers3 {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2, 3),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 4,
    MAX_ATTEMPTS = 2,
  ).* from "./props"
}
