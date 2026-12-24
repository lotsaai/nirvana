// §§5.5–5.9. Refine Connection's free flag with actual execution weights.
// running reserves a slot through lease loss until the last process is gone.
module Crew {
  const weights: int -> int
  const capacity: int
  const detached: Set[int]
  const ttl: int
  const sockets: Set[int]
  val ids = weights.keys()
  import Connection(period = 300, notifyDelay = 5, rate = 1, ids = weights.keys()) as C from "./Connection"
  import Journal(executions = weights.keys(), tools = detached) as J from "./Journal"
  import Presence(lifetime = ttl, handles = sockets,
    profiles = Set({ version: 1, tags: Set(1), capacity: capacity })) as P from "./Presence"
  def cost(xs: Set[int]): int = xs.fold(0,(sum,i) => sum+weights.get(i))
  val slots = capacity-cost(C::client.running)
  action init = all {
    capacity > 0, ids.forall(i => weights.get(i) > 0), C::init, J::init, P::init
  }
  action keepClient = C::act("idle",0,C::client)
  action keepJournal = J::change("idle",0,J::worker)
  action keepSocket = P::update("idle",0,P::link,false)
  action open(id: int): bool = all {
    J::worker.online, C::open, P::register(id,{ version: 1, tags: Set(1), capacity: capacity }), keepJournal
  }
  action crash = all { J::crash, C::failLink(false), P::close(P::link.newest) }
  action restart = all { J::restart, keepClient, keepSocket }
  val polling = C::client.busy
  val coalescing = C::client.follow
  val scheduledWake = C::client.wakeAt >= 0
  val suppressed = C::event == "ignore" and C::client.socket and C::old.notices == C::client.notices
  action notify = all { C::notice(C::client.epoch,true), keepJournal, keepSocket }
  val blockedTick = C::event == "tick" and C::client.clock.blocked == C::client.clock.time and C::client.clock.time > 0
  action claim = all { C::tick, keepJournal, keepSocket }
  action grant(batch: Set[int]): bool = all {
    cost(batch) <= slots, C::answer(batch,cost(batch) < slots), keepJournal, keepSocket
  }
  action launch(i: int): bool = all {
    C::up(C::client), C::client.held.contains(i), J::launch(i), keepClient, keepSocket
  }
  action cancel(socket: int): bool = all {
    P::message(socket), keepJournal,
    if (P::link.sockets.contains(socket) and C::client.held.size() > 0) C::cancelHeld
    else keepClient
  }
  action renew(i: int,stale: bool): bool = all {
    C::confirm(i,stale), keepSocket,
    if (stale) J::change("lost",i,{ ...J::worker, intent: J::worker.intent.put(i,J::Stale),
      db: J::worker.db.put(i,{ ...J::row(i), reason: J::Stale }) }) else keepJournal
  }
  action cancelling(i: int): bool = all {
    C::confirm(i,false), J::decide(i,J::Cancelled), keepSocket
  }
  action unanswered(delay: int): bool = all {
    C::client.due.size() > 0, C::failLink(false), P::failed(delay), keepJournal
  }
  action waitSecond = all { P::second, keepClient, keepJournal }
  val retryIn = P::link.wait
  action finish(i: int): bool = all {
    J::quiet(i), Set(J::Result,J::Cancelled).contains(J::row(i).reason),
    C::finish(i), keepJournal, keepSocket
  }
  action release(i: int): bool = all { J::quiet(i), C::stop(i), keepJournal, keepSocket }
  action supervise(i: int,a: bool): bool = all {
    C::client.running.contains(i), a, keepClient, keepSocket
  }
  action manage(i: int): bool = all {
    C::client.running.contains(i), J::manage(i,Set(J::Hang,J::Result)), keepClient, keepSocket
  }
  action step = {
    nondet i = ids.oneOf()
    nondet socket = sockets.oneOf()
    nondet batch = ids.powerset().oneOf()
    nondet stale = Bool.oneOf()
    any {
      open(socket), crash, restart, notify, claim, grant(batch), launch(i), cancel(socket), renew(i,stale),
      cancelling(i), unanswered(2*ttl+1), waitSecond,
      finish(i), release(i), manage(i)
    }
  }
  invariant accounted = and {
    slots >= 0, C::client.free == (slots > 0),
    C::client.held.subseteq(C::client.running),
    ids.forall(i => J::quiet(i) or C::client.running.contains(i)),
    (C::event == "stop" implies (not(C::old.held.contains(C::which)) and J::quiet(C::which)))
  }
  invariant crewSafe = and {
    C::linkSafe, J::safeJournal, P::newestOnly, P::retryBound, accounted,
    C::client.socket == P::active,
    (P::delivered implies C::client.due == C::old.held),
    ((P::event == "message" and not(P::delivered)) implies C::client == C::old)
  }
  val concurrent = ids.filter(i => not(J::quiet(i))).size() > 1
  val renewAll = P::delivered and C::client.due.size() > 1
  val restarted = J::verb == "restart"
  val due = C::client.due
  val held = C::client.held
  def alive(i: int): bool = not(J::quiet(i))
  action tool(i: int,p: int): bool = supervise(i,J::detach(i,p))
  action persist(i: int): bool = supervise(i,J::persist(i))
  action signal(i: int): bool = supervise(i,J::signal(i))
  action sweep(i: int): bool = supervise(i,J::sweep(i))
}
