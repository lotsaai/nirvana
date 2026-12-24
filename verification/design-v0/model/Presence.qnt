// §§5.5, 5.8. One authenticated worker. Socket handles are opaque and never reused.
module Presence {
  const lifetime: int
  type Registration = { version: int, tags: Set[int], capacity: int }
  const profiles: Set[Registration]
  const handles: Set[int]
  type Link = { row: Registration, newest: int, used: Set[int], sockets: Set[int], wait: int }
  var link: Link
  var previous: Link
  var event: str
  var handle: int
  var delivered: bool
  pure val offline: Link = { row: { version: 0, tags: Set(), capacity: 0 }, newest: 0,
    used: Set(), sockets: Set(), wait: 0 }
  val active = link.sockets.size() > 0
  action init = all {
    lifetime > 0, link' = offline, previous' = offline, event' = "init", handle' = 0, delivered' = false
  }
  action update(name: str,id: int,nextLink: Link,accepted: bool): bool = all {
    previous' = link, link' = nextLink, event' = name, handle' = id, delivered' = accepted
  }
  action register(id: int,profile: Registration): bool = all {
    link.wait == 0, handles.contains(id), not(link.used.contains(id)), profiles.contains(profile),
    update("register",id,{ ...link, row: profile, newest: id, used: link.used.union(Set(id)), sockets: Set(id) },false)
  }
  // Close callbacks and messages can arrive after replacement.
  action close(id: int): bool = all {
    link.used.contains(id),
    update("close",id,{ ...link, sockets: if (id == link.newest) Set() else link.sockets },false)
  }
  action message(id: int): bool = all {
    link.used.contains(id), update("message",id,link,link.sockets.contains(id))
  }
  // The first attempt is immediate. A failed open or unanswered reconfirmation
  // schedules a retry; the spec bounds the delay, not its growth function.
  action failed(delay: int): bool = all {
    link.wait == 0, delay > 0,
    update("failed",link.newest,{ ...link, sockets: Set(),
      wait: if (delay > 2*lifetime) 2*lifetime else delay },false)
  }
  action second = all {
    link.wait > 0, update("second",0,{ ...link, wait: link.wait-1 },false)
  }
  action step = {
    nondet id = handles.oneOf()
    nondet profile = profiles.oneOf()
    nondet delay = Set(1,lifetime,2*lifetime,2*lifetime+1).oneOf()
    any { register(id,profile), close(id), message(id), failed(delay), second }
  }
  invariant newestOnly = (link.sockets == Set() or link.sockets == Set(link.newest)) and
    (delivered implies handle == link.newest and link.sockets.contains(handle))
  invariant retryBound = link.wait >= 0 and link.wait <= 2*lifetime and
    ((event == "register" or event == "failed") implies previous.wait == 0)
  val evicted = event == "register" and previous.sockets.size() > 0
  val dropped = event == "message" and active and handle != link.newest and not(delivered)
  val capped = event == "failed" and link.wait == 2*lifetime
}
