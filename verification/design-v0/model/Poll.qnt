module Poll {
  import Timer.* from "./Timer"
  export Timer.*
  const period: int
  const window: int
  var timer: Clock
  action init = all { period > 0, window >= 0, timer' = zero }
  action tick(free: bool,wake: bool): bool = timer' = pulse(timer,period,free,wake)
  action step = {
    nondet enabledNow = Bool.oneOf()
    nondet wake = Bool.oneOf()
    tick(enabledNow,wake)
  }
  invariant deadline = timer.time-timer.lastTry < period or timer.time-timer.blocked < period
  invariant observed = timer.lastTry <= timer.time and timer.blocked <= timer.time
  // Parametric window (window, window+period]. The antecedent requires
  // elapsed time and uninterrupted ability to issue calls for that interval.
  temporal periodic = eventually(timer.time >= window+period and timer.blocked <= window)
                      implies eventually(timer.lastTry > window)
}
