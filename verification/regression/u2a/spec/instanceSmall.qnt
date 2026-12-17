// Below-minimum instance (edge row): one session, one line, one crash. Too small: no line lies beyond a window,
// so a commit that jumps the offset to the end of the file skips nothing, and witnesses needing two lines fail.
module instanceSmall {
  import props(SESSIONS = Set("s1"), MAX_LINES = 1, PER_TX = 2, MAX_CRASHES = 1, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = true).* from "./props"
}
