// -*- mode: Bluespec; -*-
// U1 instance (S2-U17): TTL 3 (S6-U04 ttl3).
module instance_ttl3 {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 3,
    MAX_TIME = 6,
    MAX_ATTEMPTS = 2,
  ).* from "./props"
}
