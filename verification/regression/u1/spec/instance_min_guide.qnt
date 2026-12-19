// -*- mode: Bluespec; -*-
/**
 * R2-U04: instance_min's constants with a guided step for the reachability of w_C5_foreignIdRefused only
 * (`quint run instance_min_guide.qnt --step=guideStep --observation=w_C5_foreignIdRefused`).
 *
 * The witness needs two sessions on two leases of the one task and a stored item in the first (claim, open, ingest,
 * clock past the expiry, takeover claim, open, ingest): at least eight specific steps, which random sampling of
 * `step` at instance_min did not reach in 350000 samples (logs/W-min-w_C5_foreignIdRefused*.log). `guideStep` only
 * narrows the nondeterministic choices to the model's own actions with fewer parameter values, so every trace of it
 * is a trace of `step`; it is never used for an invariant.
 */
module instance_min_guide {
  import props(
    TASKS = Set(1),
    WORKERS = Set(1, 2),
    SESSION_IDS = Set(1, 2),
    LEASE_IDS = Set(1, 2, 3),
    EVENT_IDS = Set(1, 2, 3),
    TTL = 2,
    MAX_TIME = 4,
    MAX_ATTEMPTS = 2,
  ).* from "./props"

  action guideStep = {
    nondet w = WORKERS.oneOf()
    nondet x = SESSION_IDS.oneOf()
    nondet l = Set(1, 2).oneOf()
    nondet b = Set([1], [1, 2]).oneOf()
    nondet c = 0.to(MAX_TIME).oneOf()
    any {
      claim(1, w),
      openSession(x, 1, w, l),
      ingest(x, w, l, b, Set(), PFailed), // results empty: no result item, pay unused; PFailed is in PAYLOADS like `step`'s
      tick(c),
    }
  }
}
