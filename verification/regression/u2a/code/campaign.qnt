// Trace generation for the steered replay campaign of unit S4-U06 (not a model change). The pinned instance's random
// walk spends most steps in `idle` once the child dies or the session is interrupted early, so settles with lines
// pending, partial-only passes, over-long and reserved-type lines are rare. `campaignStep` takes the same actions of
// the unchanged model with the constants of instance.qnt and only delays the child's death and the interrupt until
// the child has started lines: every step is a step of the model's `step`, so every trace is a trace of the model.
module campaign {
  import props(SESSIONS = Set("s1"), MAX_LINES = 3, PER_TX = 2, MAX_CRASHES = 2, MAX_INTERRUPTS = 1,
               CHILD_EMPTY_LINES = true,
               // event ids, enough for every item: 1 session x (MAX_LINES 3 + 1 result), as the frozen instance
               EVENT_ID_SUPPLY = List("e1", "e2", "e3", "e4")).* from "./props"

  action campaignStep = {
    nondet s = SESSIONS.oneOf()
    nondet kind = lineKinds(CHILD_EMPTY_LINES).oneOf()
    nondet shape = shapesOf(kind).oneOf()
    nondet n = 1.to(PER_TX).oneOf()
    any {
      env_childPublish(s),
      env_appendLine(s, kind, shape),
      env_startPartial(s, kind, shape),
      env_finishPartial(s),
      all { written.get(s) >= 2, env_childExit(s) },
      env_crash,
      all { written.get(s) >= MAX_LINES, env_interrupt(s) },
      env_helloOk,
      env_ackResult(s),
      engine_tailRead(s, n),
      engine_tailCommit(s),
      engine_tailWait(s),
      engine_settle(s),
      engine_restart,
      idle,
    }
  }
}
