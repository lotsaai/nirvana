// Edge instance: instance.qnt with CHILD_EMPTY_LINES = false, the real child (session-child.ts:79 never writes an
// empty line). C9 and C10 must hold here too; the frozen instances use the superset (true).
module instanceRealChild {
  import props(SESSIONS = Set("s1"), MAX_LINES = 3, PER_TX = 2, MAX_CRASHES = 2, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = false,
               // event ids, enough for every item: 1 session x (3 + 1)
               EVENT_ID_SUPPLY = List("e1", "e2", "e3", "e4")).* from "./props"
}
