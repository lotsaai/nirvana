// -*- mode: Bluespec; -*-
// U1 instance (S2-U17): two tasks (S6-U04 tasks2).
module instance_tasks2 {
  import props(
    TASKS = Set(1, 2),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3, 4),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 4,
    MAX_ATTEMPTS = 2,
  ).* from "./props"
}
