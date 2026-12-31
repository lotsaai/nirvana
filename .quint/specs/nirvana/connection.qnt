// docs/design/v0.md 492–507, 537–588, 594–624, 641–654, 685–692,
// 725–741, 797–854, 891–912, 1223–1246, 1355–1364.
module connection {
  type Worker = A | B
  type Job = X | Y
  type Mode = Disconnected | Confirming | Connected | Down
  type Socket = Closed | Left | Right
  type Life = Active | Expired | Cancelling | Cancelled | Revoked
  type Lease = { owner: Worker, life: Life }
  type Slot = Vacant | StartPending | Working | CancelStop | Discard
  type Call = ReportStart | FinishCancel
  type Answer = Ok | Stop | Stale | StaleLease | LeaseExpired | NotConnected
  type Delivery = Receive | Duplicate | LoseAnswer

  // children tracks unstopped process boundaries, not durable sessions.
  type Local = {
    mode: Mode, slots: Job -> Slot, children: Set[Job],
    renewPending: bool,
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

  pure def disconnect(l: Local, mode: Mode): Local = { ...l, mode: mode, renewPending: false }

  pure def opened(l: Local): Local = {
    val needsConfirmation = held(l) != Set()
    { ...l, renewPending: needsConfirmation, mode: if (needsConfirmation) Confirming else Connected }
  }

  // 641–648. Close names its socket, never just the worker. The other socket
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

  // 495, 552–566, 577–588. Registration is checked once for the whole call.
  // Owner here identifies the current grant, not the owner of a released grant.
  pure def renewStatus(w: Worker, lease: Lease): Answer =
    if (lease.owner != w or lease.life == Revoked or lease.life == Cancelled) Stale
    else if (lease.life == Cancelling) Stop
    else Ok

  // 797–805, 845–854, 1359. Apply the entire answer before admitting work.
  pure def applyBatch(l: Local, batch: Set[Job], replies: Job -> Answer): Local = {
    val slots = jobs.mapBy(j =>
      if (not(batch.contains(j))) l.slots.get(j)
      else match replies.get(j) {
        | Stale => Discard
        | Stop => CancelStop
        | _ => l.slots.get(j)
      })
    // Only startup has held work without a child to continue.
    val children = if (l.mode == Confirming)
      l.children.union(batch.filter(j => replies.get(j) == Ok
        and (slots.get(j) == StartPending or slots.get(j) == Working)))
      else l.children
    { ...l, mode: Connected, slots: slots, children: children, renewPending: false }
  }

  action renew(w: Worker, how: Delivery): bool = {
    val l = clients.get(w)
    val batch = held(l)
    val answer = if (sockets.get(w) == Closed) NotConnected else Ok
    val replies = (if (answer == Ok) batch else Set()).mapBy(j => renewStatus(w, leases.get(j)))
    val client = if (answer == NotConnected) disconnect(l, Disconnected)
      else match how {
        | Receive => applyBatch(l, batch, replies)
        | Duplicate => { ...l, renewPending: true }
        | LoseAnswer => disconnect(l, Disconnected)
      }
    all {
      l.mode == Confirming or l.mode == Connected,
      batch != Set(),
      updateClient(w, client),
      // Active and cancelling extensions leave abstract life unchanged.
      leases' = if (answer == Ok) jobs.mapBy(j =>
        if (batch.contains(j)) {
          val lease = leases.get(j)
          if (replies.get(j) == Ok) { ...lease, life: Active } else lease
        } else leases.get(j))
        else leases,
    }
  }

  pure def answered(l: Local, j: Job, op: Call, reply: Answer): Local =
    if (reply == NotConnected) disconnect(l, Disconnected)
    else if (reply == LeaseExpired) { ...l, renewPending: true }
    else {
      val slot = if (reply == StaleLease) Discard
                 else if (reply == Stop) CancelStop
                 else if (op == FinishCancel) Vacant else Working
      { ...l, slots: l.slots.set(j, slot) }
    }

  // 552–588. Report refusals and same-key finish replay are per lease.
  pure def response(s: Socket, holder: Worker, lease: Lease, op: Call): Answer =
    if (s == Closed) NotConnected
    else if (lease.owner != holder or lease.life == Revoked) StaleLease
    else if (lease.life == Cancelled and op != FinishCancel) StaleLease
    else if (lease.life == Expired) LeaseExpired
    else if (lease.life == Cancelling and op != FinishCancel) Stop
    else Ok

  pure def accept(lease: Lease, op: Call, reply: Answer): Lease =
    if (reply != Ok) lease
    else { ...lease, life: if (op == FinishCancel) Cancelled else Active }

  pure def canSend(l: Local, j: Job, op: Call): bool = and {
    l.mode == Connected,
    not(l.renewPending),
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

  // 685–692, 1223–1230. Cancel carries no lease id. Delivery is best effort.
  action cancel(j: Job, notify: bool): bool = {
    val lease = leases.get(j)
    val w = lease.owner
    val l = clients.get(w)
    val delivered = notify and sockets.get(w) != Closed and l.mode == Connected
    all {
      lease.life == Active,
      leases' = leases.set(j, { ...lease, life: Cancelling }),
      clients' = if (delivered and held(l) != Set())
        clients.set(w, { ...l, renewPending: true }) else clients,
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

  // 623–624, 725–741. Two unit slots. Only the daemon knows which are free.
  pure def wantsWork(l: Local): bool = and {
    l.mode == Connected,
    not(l.renewPending),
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

  // 732–733, 852, 904–912. Discard forgets unsent reports at once;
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

  // 893–895, 1359. Startup drains residuals before open; held slots and reports survive.
  action restart(w: Worker): bool = all {
    clients.get(w).mode == Down,
    change(w, { ...clients.get(w), mode: Disconnected, children: Set() }),
  }

  action disconnectClient(w: Worker): bool = all {
    clients.get(w).mode == Confirming or clients.get(w).mode == Connected,
    change(w, disconnect(clients.get(w), Disconnected)),
  }

  action workerStep(w: Worker): bool = {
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
        nondet how = Set(Receive, Duplicate, LoseAnswer).oneOf()
        renew(w, how)
      },
      {
        nondet j = jobs.oneOf()
        any {
          stop(w, j),
          destroy(w, j),
          {
            nondet how = Set(Receive, Duplicate, LoseAnswer).oneOf()
            val op = if (clients.get(w).slots.get(j) == StartPending) ReportStart else FinishCancel
            deliver(w, j, op, how)
          },
        }
      },
    }
  }

  // Enter with two live jobs granted to A. Both can move to B and back.
  action init = {
    val idle = { mode: Connected, slots: jobs.mapBy(j => Vacant), children: Set(), renewPending: false }
    all {
      clients' = Map(A -> receiveGrants(idle, jobs), B -> idle),
      sockets' = workers.mapBy(w => Left),
      leases' = jobs.mapBy(j => { owner: A, life: Active }),
    }
  }

  // 1364. Control-plane restart loses connections, never leases or local work.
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
      l.renewPending implies held(l) != Set(),
      l.mode == Confirming implies l.renewPending,
      (l.mode == Disconnected or l.mode == Down) implies not(l.renewPending),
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
      l.slots.get(j) == Discard implies (not(pending(l, j)) and not(held(l).contains(j))),
    })
  })

  observation confirmingBoth = workers.exists(w => clients.get(w).mode == Confirming and held(clients.get(w)) == jobs)
  observation cancelFanout = jobs.exists(j => {
    val lease = leases.get(j)
    val l = clients.get(lease.owner)
    lease.life == Cancelling and l.mode == Connected and l.renewPending and held(l) == jobs
  })
  observation superseded = workers.exists(w => sockets.get(w) == Right)
  observation serverDrop = workers.exists(w => clients.get(w).mode == Connected and sockets.get(w) == Closed)
  observation displaced = jobs.exists(j => workers.forall(w => clients.get(w).children.contains(j)))
  observation stopping = workers.exists(w => clients.get(w).children.exists(j => clients.get(w).slots.get(j) == Discard))
}
