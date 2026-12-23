module Seconds {
  import Poll(period = 3, window = 1).* from "./Poll"
  val attempted = timer.lastTry > 0
  val blocked = timer.blocked > 0
  run dueTest = init.then(tick(true,true)).then(tick(true,false)).then(tick(true,false))
    .expect(timer.lastTry == 1).then(tick(true,false)).expect(timer.lastTry == 4)
  run unavailableTest = init.then(tick(true,true)).then(tick(false,false)).then(tick(false,false))
    .then(tick(false,false)).expect(timer.lastTry == 1 and timer.blocked == 4)
}
