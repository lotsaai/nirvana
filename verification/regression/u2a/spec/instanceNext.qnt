// Next-scale instance (sampled): two sessions, four lines each, three crashes, one interrupt, empty lines allowed.
// The second session checks that no action couples sessions; one more line and crash than instance.qnt.
module instanceNext {
  import props(SESSIONS = Set("s1", "s2"), MAX_LINES = 4, PER_TX = 2, MAX_CRASHES = 3, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = true).* from "./props"
}
