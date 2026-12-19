// Minimum instance for the frozen checks of C9-C11: one session, three lines, two lines per tail transaction, two
// crashes, one interrupt, empty lines allowed. Three lines let one window (two lines) leave a third behind, so a
// skipped or duplicated line (C9), a crash mid-drain with lines pending (C9, C11) and an empty line between two
// non-empty ones (C9's reworded "non-empty") all fit in one run; two crashes allow a crash inside a pass and one
// after a restart. One session suffices: U2a's state is per session and no action couples sessions.
module instance {
  import props(SESSIONS = Set("s1"), MAX_LINES = 3, PER_TX = 2, MAX_CRASHES = 2, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = true,
               // event ids, enough for every item: 1 session x (MAX_LINES 3 + 1 result), as the frozen instance
               EVENT_ID_SUPPLY = List("e1", "e2", "e3", "e4")).* from "./props"
}
