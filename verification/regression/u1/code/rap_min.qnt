// -*- mode: Bluespec; -*-
// S6-U04 generated instance (tools/mkinst.py): do not edit.
module rap_min {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 4,
    MAX_ATTEMPTS = 2,
    NOW0 = 0,
    EXPIRE_ON_REQUEST = true,
    RECORD_ON_REFUSAL = true,
    OPEN_RECORD = 2,
  ).* from "./props"
}
