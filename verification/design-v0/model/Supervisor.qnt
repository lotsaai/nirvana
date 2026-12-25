// §§5.8–5.9, 5.11–5.15. One execution's job child; Journal handles
// cross-execution tag isolation. Crashes erase observations, not external facts.
module Supervisor {
  type Stop = NoneYet | Hang | Cancel | Stale
  type Run = { daemon: bool, confirmed: bool, planned: bool, checking: bool,
               reserved: bool, linked: int, recorded: int, occupant: int, observed: int,
               children: int, stop: Stop, cancelled: bool, asked: bool, saved: bool,
               workspace: bool, removing: bool, reported: bool }
  var r: Run
  var prev: Run
  var event: str
  pure val fresh: Run = { daemon: true, confirmed: true, planned: false, checking: false,
    reserved: false, linked: 0, recorded: 0, occupant: 0, observed: 0,
    children: 0, stop: NoneYet, cancelled: false, asked: false, saved: false,
    workspace: true, removing: false, reported: false }
  action init = all { r' = fresh, prev' = fresh, event' = "init" }
  action move(e: str, x: Run): bool = all { prev' = r, r' = x, event' = e }
  action crash = all { r.daemon, move("crash",{ ...r, daemon: false, confirmed: false,
    planned: false, checking: false, observed: 0, removing: false }) }
  action restart = all { not(r.daemon), move("restart",{ ...r, daemon: true }) }
  action disconnect = all { r.confirmed, move("disconnect",{ ...r, confirmed: false }) }
  action confirm = all { r.daemon, not(r.confirmed), r.stop != Stale, move("confirm",{ ...r, confirmed: true }) }
  action lose = all { r.daemon, move("lose",{ ...r, stop: Stale, confirmed: false }) }
  action plan = all {
    r.daemon, r.confirmed, not(r.reserved), r.workspace, not(r.saved), not(r.planned),
    r.stop == NoneYet or r.stop == Hang, move("plan",{ ...r, planned: true })
  }
  // The execution's outstanding launch survives a daemon crash even before
  // link(). A later launch must reconcile it, not trust an empty SQLite PID.
  action launch = all {
    r.daemon, r.planned, r.confirmed, not(r.reserved), not(r.asked),
    r.stop == NoneYet or r.stop == Hang,
    move("spawn",{ ...r, planned: false, reserved: true, children: r.children+1,
      occupant: 1, observed: 0, stop: NoneYet })
  }
  // 1 is the current child's start identity, 2 an unrelated PID incarnation.
  action linkChild = all { r.occupant == 1, r.linked == 0, move("link",{ ...r, linked: 1 }) }
  action attach = all { r.daemon, r.linked != 0, r.recorded == 0, move("attach",{ ...r, recorded: r.linked }) }
  action beginCheck = all {
    r.daemon, r.recorded != 0, r.stop == NoneYet, not(r.checking), move("sample",{ ...r, checking: true })
  }
  action finishCheck = all {
    r.daemon, r.checking, move("hang",{ ...r, checking: false,
      stop: if (r.stop == NoneYet) Hang else r.stop })
  }
  action cancel = all { r.daemon, r.stop != Stale, not(r.asked),
    move("cancel",{ ...r, cancelled: true, stop: Cancel }) }
  action ask = all { r.occupant == 1, r.linked != 0, not(r.asked), move("ask",{ ...r, asked: true }) }
  action recover = all { r.daemon, r.asked, not(r.saved), r.stop != Stale,
    move("recover",{ ...r, saved: true }) }
  action inspect = all { r.daemon, r.stop != NoneYet, r.recorded != 0,
    move("inspect",{ ...r, observed: r.occupant }) }
  // Revalidation is per signal. Delivery targets the inspected identity, not
  // whoever happens to occupy its numeric PID later. A signal need not reap.
  action signal = all { r.daemon, r.observed != 0, r.observed == r.recorded,
    r.occupant == r.observed, move("signal",{ ...r, observed: 0 }) }
  action exitChild = all { r.occupant == 1, move("exit",{ ...r, occupant: 0, children: r.children-1 }) }
  action reuse = all { r.occupant == 0, r.linked != 0, move("reuse",{ ...r, occupant: 2 }) }
  action reap = all { r.daemon, r.reserved, r.occupant != 1,
    move("reap",{ ...r, reserved: false, recorded: 0, linked: 0, observed: 0, checking: false }) }
  action remove = all { r.daemon, r.stop == Cancel, not(r.asked), not(r.reserved), r.workspace,
    not(r.removing), move("remove",{ ...r, removing: true }) }
  action removed(ok: bool): bool = all { r.removing,
    move(if (ok) "removed" else "failed",{ ...r, removing: false, workspace: not(ok) }) }
  action report = all { r.daemon, r.confirmed, r.stop == Cancel, not(r.workspace), not(r.reported),
    move("cancelled",{ ...r, reported: true }) }
  action step = any { crash, restart, disconnect, confirm, lose, plan, launch, linkChild, attach,
    beginCheck, finishCheck, cancel, ask, recover, inspect, signal, exitChild, reuse, reap,
    remove, removed(false), removed(true), report }

  invariant oneChild = r.children >= 0 and r.children <= 1
  invariant launchAuthority = event == "spawn" implies
    (prev.daemon and prev.confirmed and not(prev.cancelled) and prev.stop != Stale)
  invariant signalIdentity = event == "signal" implies
    (prev.occupant == 1 and prev.recorded == prev.occupant and prev.children == 1)
  invariant cancellation = r.cancelled implies (r.stop == Cancel or r.stop == Stale)
  invariant questionRecovery = (prev.asked implies
    (r.asked and event != "spawn" and not(r.reported) and r.workspace)) and (r.saved implies r.asked)
  invariant cleanupOrder = (r.reported implies (not(r.workspace) and r.cancelled and r.children == 0)) and
    (event == "failed" implies (r.workspace and not(r.reported)))
}
