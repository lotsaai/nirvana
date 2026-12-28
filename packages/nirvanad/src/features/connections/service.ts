import { notificationText, refuse, subscriptionId } from "@nirvana/wire";
import type { SubscriptionId, WorkerId } from "@nirvana/wire";
import type { AnnouncementRate, Registration, WorkerConnection, WorkerSocket } from "./types.ts";

const registrations = new Map<WorkerId, Registration>();
/** They can still deliver frames until they have closed. */
const superseded = new WeakSet<WorkerSocket>();
/** The times of the last announcements, at most as many as the rate allows. */
let announced: readonly number[] = [];

/** Makes this the one socket of the worker, and closes the one that was. */
export function register({ worker, socket }: WorkerConnection): SubscriptionId {
  const previous = registrations.get(worker)?.socket;
  const subscription = subscriptionId(Bun.randomUUIDv7());
  registrations.set(worker, { socket, subscription });
  if (previous && previous !== socket) {
    superseded.add(previous);
    previous.close(4001, "superseded");
  }
  return subscription;
}

const registrationOf = ({ worker, socket }: WorkerConnection): Registration | null => {
  const registration = registrations.get(worker);
  return registration?.socket === socket ? registration : null;
};

/** False when this is not the active subscription of the socket. */
export function unregister(connection: WorkerConnection, subscription: SubscriptionId): boolean {
  if (registrationOf(connection)?.subscription !== subscription) return false;
  return registrations.delete(connection.worker);
}

/** The socket has closed. The late close of a superseded one leaves its successor registered. */
export function disconnect(connection: WorkerConnection): void {
  if (registrationOf(connection)) registrations.delete(connection.worker);
}

export const isActive = (worker: WorkerId): boolean => registrations.has(worker);

/** What still arrives on such a socket is dropped. */
export const isSuperseded = (socket: WorkerSocket): boolean => superseded.has(socket);

/** Check 2 of every worker call (docs/design/v0.md, 5.4). */
export function requireRegistered(connection: WorkerConnection): void {
  if (!registrationOf(connection)) throw refuse(-32003);
}

// Notifications wait for the next task. The answer to a worker_subscribe that was accepted before has then been sent, and
// the worker knows its subscription.

/** Best effort, to the holder of a job that is now cancelling. */
export function notifyCancel(worker: WorkerId): void {
  setImmediate(() => {
    const registration = registrations.get(worker);
    if (registration) registration.socket.send(notificationText({ subscription: registration.subscription, result: { type: "cancel" } }));
  });
}

/** Tells every registered worker that a job is available. What exceeds the rate is not announced later either. */
export function announceJob({ limit, interval }: AnnouncementRate): void {
  setImmediate(() => {
    const now = Date.now();
    const recent = announced.filter((time) => now - time < interval * 1000);
    if (registrations.size === 0 || recent.length >= limit) return;
    announced = [...recent, now];
    for (const { socket, subscription } of registrations.values()) {
      socket.send(notificationText({ subscription, result: { type: "job_available" } }));
    }
  });
}
