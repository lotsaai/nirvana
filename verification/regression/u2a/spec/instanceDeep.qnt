// Next-scale instance (exhaustive with TLC): one session, four lines, three crashes, one interrupt, empty lines
// allowed: one more line and one more crash than instance.qnt.
module instanceDeep {
  import props(SESSIONS = Set("s1"), MAX_LINES = 4, PER_TX = 2, MAX_CRASHES = 3, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = true).* from "./props"
}
