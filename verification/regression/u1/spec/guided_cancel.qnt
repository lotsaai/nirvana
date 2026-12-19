// -*- mode: Bluespec; -*-
// S8-U02 directed run (as S2-U17 dguided): att3 sizes, steps on task 1 only, cancel included.
// S8-U03: S8-U02's guided_cancel.qnt without its local inv_C8cancel/inv_C8x (now part of inv_C8 in props.qnt).
// R8-U01: rebuilt on the seq-free frozen model (cb70d7fc): MAX_SEQ = 3 replaced by instance_att3's EVENT_IDS; the
// step only narrows `step` to task 1's claim, renew, read, sweep, tick and cancel (no session, no ingest).
module guided_cancel {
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

  action gstep = {
    nondet w = WORKERS.oneOf()
    nondet l = LEASE_IDS.oneOf()
    nondet c = 0.to(MAX_TIME).oneOf()
    any { claim(1, w), renew(1, w, l), read(1), sweep, tick(c), cancel(1) }
  }
  // the broken step taken: a cancel of a task that counted as failed by the clock the cancel read
  val g_cancelBroken: bool = and {
    lastReq.kind == KCancel,
    reportTask(prevTasks, prevLeases, prevNow, 1) == TFailed,
    tasks.get(1).status == TCancelled,
  }
  val not_g_cancelBroken: bool = not(g_cancelBroken)
}
