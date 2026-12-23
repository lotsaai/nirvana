// One scheduler tick per logical second. An extra trigger can only bring
// an attempt forward. Waiting for a claim answer is a blocked tick.
module Timer {
  type Clock = { time: int, lastTry: int, blocked: int }
  pure val zero: Clock = { time: 0, lastTry: -1, blocked: 0 }
  pure def pulse(s: Clock,p: int,canSend: bool,trigger: bool): Clock = {
    val t = s.time+1
    if (not(canSend)) { ...s, time: t, blocked: t }
    else if (trigger or s.lastTry < 0 or t-s.lastTry >= p) { ...s, time: t, lastTry: t }
    else { ...s, time: t }
  }
}
