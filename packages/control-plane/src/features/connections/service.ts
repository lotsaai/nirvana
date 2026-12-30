import { notificationText, refuse } from "@nirvana/wire";
import type { WorkerId } from "@nirvana/wire";
import { type Time, timestampOf } from "../../lib/time.ts";
import type { Operation } from "../state";
import type { Connections, Registration, StagedChange, WorkerConnection, WorkerPeer } from "./types.ts";

export function createConnections(time: Time): Connections {
  const registrations = new Map<WorkerId, Registration>();
  /** They can still deliver frames until they have closed. */
  const superseded = new WeakSet<WorkerPeer>();
  const closed = new WeakSet<WorkerPeer>();

  const registrationOf = ({ worker, peer }: WorkerConnection): Registration | null => {
    const registration = registrations.get(worker);
    return registration?.peer === peer ? registration : null;
  };

  /** Replaces the registration of a worker. What was there comes back when the change is undone, unless it has closed. */
  function replace(worker: WorkerId, next: Registration | null): StagedChange {
    const previous = registrations.get(worker);
    const isSucceeded = previous && next && previous.peer !== next.peer;
    // At once, so that nothing which it has sent before can take the place of its successor.
    if (isSucceeded) superseded.add(previous.peer);
    if (next) registrations.set(worker, next);
    else registrations.delete(worker);
    return {
      commit() {
        if (!isSucceeded) return;
        try {
          previous.peer.close(4001, "superseded");
        } catch {
          // The previous socket may already be gone. Its replacement has committed.
        }
      },
      undo() {
        if (isSucceeded) superseded.delete(previous.peer);
        // Someone else has registered since.
        if ((registrations.get(worker) ?? next) !== next) return;
        if (previous && !closed.has(previous.peer)) registrations.set(worker, previous);
        else registrations.delete(worker);
      },
    };
  }

  return {
    register({ worker, peer }, subscription) {
      return replace(worker, { peer, subscription });
    },
    unregister: ({ worker }) => replace(worker, null),
    disconnect(connection) {
      closed.add(connection.peer);
      if (registrationOf(connection)) registrations.delete(connection.worker);
    },
    isActive: (worker) => registrations.has(worker),
    isAnyActive: () => registrations.size > 0,
    subscriptionOf: (connection) => registrationOf(connection)?.subscription ?? null,
    isSuperseded: ({ peer }) => superseded.has(peer),
    hasClosed: ({ peer }) => closed.has(peer),
    notify(type, worker) {
      const recipients = [...registrations].filter(([id]) => worker === undefined || worker === id);
      // In a task of its own: the answer to a worker_subscribe that was accepted before is then sent, and the worker
      // knows its subscription. Who has gone or subscribed again since gets nothing.
      time.after(0, () => {
        for (const [id, registration] of recipients) {
          const { peer, subscription } = registration;
          if (registrations.get(id) !== registration) continue;
          try {
            peer.send(notificationText({ subscription, result: { type } }));
          } catch {
            // One broken socket must not suppress notifications to the others.
          }
        }
      });
    },
  };
}

/** Check 2 of every worker call (docs/design/v0.md, 5.4). */
export function requireRegistered({ connections }: Operation, connection: WorkerConnection): void {
  if (connections.subscriptionOf(connection) === null) throw refuse(-32003);
}

/** To the holder of a job that is now cancelling. */
export const notifyCancel = ({ connections, afterCommit }: Operation, worker: WorkerId): void =>
  afterCommit(() => connections.notify("cancel", worker));

/** Tells every registered worker that a job is available. What exceeds the rate is not announced later either. */
export function announceJob({ records, connections, now, settings, afterCommit }: Operation): void {
  const { limit, interval } = settings.announcements;
  const recent = records.announcements().filter((time) => now.getTime() - Date.parse(time) < interval * 1000);
  if (!connections.isAnyActive() || recent.length >= limit) return;
  records.saveAnnouncements([...recent, timestampOf(now)]);
  afterCommit(() => connections.notify("job_available"));
}
