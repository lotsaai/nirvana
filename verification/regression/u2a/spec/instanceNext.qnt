// Next-scale instance (sampled): two sessions, four lines each, three crashes, one interrupt, empty lines allowed.
// The second session checks that no action couples sessions; one more line and crash than instance.qnt.
module instanceNext {
  import props(SESSIONS = Set("s1", "s2"), MAX_LINES = 4, PER_TX = 2, MAX_CRASHES = 3, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = true,
               // event ids, enough for every item: 2 sessions x (4 + 1)
               EVENT_ID_SUPPLY = List("e1", "e2", "e3", "e4", "e5", "e6", "e7", "e8", "e9", "e10")).* from "./props"
}
