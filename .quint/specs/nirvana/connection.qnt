// docs/design/v0.md 492–498, 591–606, 621–634, 659–675, 766–822, 859–897, 1251–1260.
module connection {
  type Worker = A | B
  type Job = X | Y
  type Mode = Disconnected | Confirming | Connected | Down
  type Socket = Closed | Left | Right
  type Life = Active | Expired | Cancelling | Cancelled | Revoked
  type Lease = { owner: Worker, life: Life }
  type Slot = Vacant | StartPending | Working | CancelStop | Discard
  type Call = Renew | ReportStart | FinishCancel
  type Answer = Ok | Stop | StaleLease | LeaseExpired | NotConnected
  type Delivery = Receive | Duplicate | LoseAnswer

  // children tracks unstopped process boundaries, not durable sessions.
  type Local = {
    mode: Mode, slots: Job -> Slot, children: Set[Job],
    renewals: Set[Job],
  }

  pure val workers = Set(A, B)
  pure val jobs = Set(X, Y)

  var clients: Worker -> Local
  var sockets: Worker -> Socket
  var leases: Job -> Lease

  // A fresh lease is identified here by job and holder. A worker cannot
  // acquire another for that job while it still has a slot or pending call.
  pure def held(l: Local): Set[Job] = jobs.filter(j =>
    l.slots.get(j) != Vacant and l.slots.get(j) != Discard)

  pure def pending(l: Local, j: Job): bool = or {
    l.slots.get(j) == StartPending,
    l.slots.get(j) == CancelStop and not(l.children.contains(j)),
  }

  pure def disconnect(l: Local, mode: Mode): Local = { ...l, mode: mode, renewals: Set() }

  pure def opened(l: Local): Local = {
    val batch = held(l)
    { ...l, renewals: batch, mode: if (batch == Set()) Connected else Confirming }
  }

  // 627–634. Close names its socket, never just the worker. The other socket
  // can finish closing after a replacement has already registered.
  pure def closed(current: Socket, closing: Socket): Socket =
    if (closing == current) Closed else current

  action open(w: Worker): bool = all {
    clients.get(w).mode == Disconnected,
    clients' = clients.set(w, opened(clients.get(w))),
    sockets' = sockets.set(w, if (sockets.get(w) == Left) Right else Left),
    leases' = leases,
  }

  action close(w: Worker, socket: Socket): bool = all {
    sockets.get(w) != Closed,
    sockets' = sockets.set(w, closed(sockets.get(w), socket)),
    clients' = clients,
    leases' = leases,
  }

  // Socket names are relative to one registration. Once the client has gone,
  // name any remaining server socket Left; its delayed close cannot close Right.
  action updateClient(w: Worker, l: Local): bool = all {
    clients' = clients.set(w, l),
    sockets' = if ((l.mode == Disconnected or l.mode == Down) and sockets.get(w) == Right)
                 sockets.set(w, Left) else sockets,
  }

  action change(w: Worker, l: Local): bool = all {
    updateClient(w, l),
    leases' = leases,
  }

  // 772–779. Each member of the batch is independently deliverable, including
  // in reverse order. The last answer opens the local reporting gate.
  pure def answered(l: Local, j: Job, op: Call, reply: Answer): Local = {
    val rest = l.renewals.exclude(Set(j))
    val slot = if (reply == StaleLease) Discard
               else if (reply == Stop) CancelStop
               else if (op == FinishCancel) Vacant
               else if (op == ReportStart) Working else l.slots.get(j)
    if (reply == NotConnected) disconnect(l, Disconnected)
    else if (reply == LeaseExpired) { ...l, renewals: l.renewals.union(Set(j)) }
    else {
      val slots = l.slots.set(j, slot)
      // After startup only confirmed, non-cancelling work can start a fresh process.
      val children = if (l.mode == Confirming and rest == Set())
        l.children.union(jobs.filter(k => slots.get(k) == StartPending or slots.get(k) == Working))
        else l.children
      { ...l, slots: slots, children: children, renewals: rest,
        mode: if (rest == Set()) Connected else l.mode }
    }
  }

  // 789–800. Only the receiver inspects socket presence and lease ownership.
  pure def response(s: Socket, holder: Worker, lease: Lease, op: Call): Answer =
    if (s == Closed) NotConnected
    else if (lease.owner != holder or lease.life == Revoked) StaleLease
    else if (lease.life == Cancelled and op != FinishCancel) StaleLease
    else if (lease.life == Expired and op != Renew) LeaseExpired
    else if (lease.life == Cancelling and op != FinishCancel) Stop
    else Ok

  pure def accept(lease: Lease, op: Call, reply: Answer): Lease =
    if (reply != Ok) lease
    else { ...lease, life: if (op == FinishCancel) Cancelled else Active }

  pure def canSend(l: Local, j: Job, op: Call): bool =
    if (op == Renew) l.renewals.contains(j)
    else and {
      l.mode == Connected,
      not(l.renewals.contains(j)),
      pending(l, j),
      (op == ReportStart) == (l.slots.get(j) == StartPending),
    }

  // Duplicating a call delivers a copy while leaving the original in flight.
  // A lost reply preserves the server effect; timeout closes the client side.
  action deliver(w: Worker, j: Job, op: Call, how: Delivery): bool = {
    val l = clients.get(w)
    val lease = leases.get(j)
    val reply = response(sockets.get(w), w, lease, op)
    val client = match how {
      | Receive => answered(l, j, op, reply)
      | Duplicate => l
      | LoseAnswer => disconnect(l, Disconnected)
    }
    all {
      canSend(l, j, op),
      updateClient(w, client),
      leases' = leases.set(j, accept(lease, op, reply)),
    }
  }

  // 661–667, 1121–1127. Cancel carries no lease id. Delivery is best effort.
  action cancel(j: Job, notify: bool): bool = {
    val lease = leases.get(j)
    val w = lease.owner
    val l = clients.get(w)
    val delivered = notify and sockets.get(w) != Closed and l.mode == Connected
    all {
      lease.life == Active,
      leases' = leases.set(j, { ...lease, life: Cancelling }),
      clients' = if (delivered) clients.set(w, { ...l, renewals: held(l) }) else clients,
      sockets' = sockets,
    }
  }

  action expire(j: Job): bool = {
    val lease = leases.get(j)
    all {
      lease.life == Active or lease.life == Cancelling,
      leases' = leases.set(j, { ...lease, life: if (lease.life == Active) Expired else Revoked }),
      clients' = clients,
      sockets' = sockets,
    }
  }

  // 632–634, 703–716. Two unit slots. Only the daemon knows which are free.
  pure def wantsWork(l: Local): bool = and {
    l.mode == Connected,
    jobs.exists(j => l.slots.get(j) == Vacant),
    jobs.forall(j => not(pending(l, j))),
  }

  pure def receiveGrants(l: Local, batch: Set[Job]): Local = {
    ...l, children: l.children.union(batch),
    slots: jobs.mapBy(j => if (batch.contains(j)) StartPending else l.slots.get(j)),
  }

  action claim(w: Worker, delivered: bool): bool = {
    val l = clients.get(w)
    val free = jobs.filter(j => l.slots.get(j) == Vacant)
    val online = sockets.get(w) != Closed
    val batch = free.filter(j => online and leases.get(j).life == Expired)
    val client = if (online and delivered) receiveGrants(l, batch) else disconnect(l, Disconnected)
    all {
      wantsWork(l),
      leases' = jobs.mapBy(j => if (batch.contains(j)) { owner: w, life: Active } else leases.get(j)),
      updateClient(w, client),
    }
  }

  // 706–708, 820, 870–880, 980–982. Discard forgets unsent reports at once;
  // residual processes block release until stop completes.
  action stop(w: Worker, j: Job): bool = {
    val l = clients.get(w)
    all {
      l.mode != Down,
      l.slots.get(j) == Discard or l.slots.get(j) == CancelStop,
      l.children.contains(j),
      change(w, { ...l, children: l.children.exclude(Set(j)) }),
    }
  }

  action destroy(w: Worker, j: Job): bool = {
    val l = clients.get(w)
    all {
      l.mode != Down,
      l.slots.get(j) == Discard,
      not(l.children.contains(j)),
      change(w, { ...l, slots: l.slots.set(j, Vacant) }),
    }
  }

  action crash(w: Worker): bool = all {
    clients.get(w).mode != Down,
    change(w, disconnect(clients.get(w), Down)),
  }

  // 892–897. Startup drains all residuals before open; held slots and reports survive.
  action restart(w: Worker): bool = all {
    clients.get(w).mode == Down,
    change(w, { ...clients.get(w), mode: Disconnected, children: Set() }),
  }

  action disconnectClient(w: Worker): bool = all {
    clients.get(w).mode == Confirming or clients.get(w).mode == Connected,
    change(w, disconnect(clients.get(w), Disconnected)),
  }

  action workerStep(w: Worker): bool = {
    val l = clients.get(w)
    any {
      open(w),
      close(w, Left),
      close(w, Right),
      crash(w),
      restart(w),
      disconnectClient(w),
      claim(w, true),
      claim(w, false),
      {
        nondet j = jobs.oneOf()
        any {
          stop(w, j),
          destroy(w, j),
          all {
            l.mode == Connected,
            held(l).contains(j),
            change(w, { ...l, renewals: l.renewals.union(Set(j)) }),
          },
          {
            nondet how = Set(Receive, Duplicate, LoseAnswer).oneOf()
            val op = if (l.renewals.contains(j)) Renew
                     else if (l.slots.get(j) == StartPending) ReportStart else FinishCancel
            deliver(w, j, op, how)
          },
        }
      },
    }
  }

  // Enter with two live jobs granted to A. Both can move to B and back.
  action init = {
    val idle = { mode: Connected, slots: jobs.mapBy(j => Vacant), children: Set(), renewals: Set() }
    all {
      clients' = Map(A -> receiveGrants(idle, jobs), B -> idle),
      sockets' = workers.mapBy(w => Left),
      leases' = jobs.mapBy(j => { owner: A, life: Active }),
    }
  }

  // 1260. Control-plane restart loses connections, never leases or local work.
  action restartControl = all {
    sockets' = workers.mapBy(w => Closed),
    clients' = clients,
    leases' = leases,
  }

  action step = any {
    workerStep(A),
    workerStep(B),
    {
      nondet j = jobs.oneOf()
      any { expire(j), cancel(j, true), cancel(j, false) }
    },
    restartControl,
  }

  invariant confirmationGate = workers.forall(w => {
    val l = clients.get(w)
    and {
      l.renewals.subseteq(held(l)),
      l.mode == Confirming implies l.renewals != Set(),
      (l.mode == Disconnected or l.mode == Down) implies l.renewals == Set(),
      l.mode != Connected implies and {
        not(wantsWork(l)),
        jobs.forall(j => not(canSend(l, j, ReportStart) or canSend(l, j, FinishCancel))),
      },
    }
  })

  invariant cleanup = workers.forall(w => {
    val l = clients.get(w)
    jobs.forall(j => and {
      l.children.contains(j) implies l.slots.get(j) != Vacant,
      l.slots.get(j) == Discard implies not(pending(l, j) or l.renewals.contains(j)),
    })
  })

  observation confirmingBoth = workers.exists(w => clients.get(w).mode == Confirming and clients.get(w).renewals == jobs)
  observation cancelFanout = jobs.exists(j => {
    val lease = leases.get(j)
    val l = clients.get(lease.owner)
    lease.life == Cancelling and l.mode == Connected and l.renewals == jobs
  })
  observation superseded = workers.exists(w => sockets.get(w) == Right)
  observation serverDrop = workers.exists(w => clients.get(w).mode == Connected and sockets.get(w) == Closed)
  observation displaced = jobs.exists(j => workers.forall(w => clients.get(w).children.contains(j)))
  observation stopping = workers.exists(w => clients.get(w).children.exists(j => clients.get(w).slots.get(j) == Discard))
}
