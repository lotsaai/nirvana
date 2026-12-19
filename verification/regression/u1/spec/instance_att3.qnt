// -*- mode: Bluespec; -*-
// U1 instance (S2-U17): three attempts, the code default (S6-U04 att3).
module instance_att3 {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3, 4),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 6,
    MAX_ATTEMPTS = 3,
  ).* from "./props"
}
