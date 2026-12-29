import type { SubscriptionId, WorkerId, WorkerNotificationPayload } from "@nirvana/wire";

/** The worker's end of a connection, as the control plane reaches it. */
export interface WorkerPeer {
  /** The base URL under which the worker reached the control plane. */
  readonly origin: string;
  send(message: string): void;
  close(code: number, reason: string): void;
}

/** One open socket of a worker, registered or not. */
export interface WorkerConnection {
  readonly worker: WorkerId;
  readonly peer: WorkerPeer;
}

export interface Registration {
  readonly peer: WorkerPeer;
  readonly subscription: SubscriptionId;
}

/** A change that is seen at once. It is followed by either of these, when the records are kept or not. */
export interface StagedChange {
  commit(): void;
  undo(): void;
}

/** The sockets that are open now. They end with the process, so they are no records. */
export interface Connections {
  /** Makes this the one socket of the worker, and closes the one that was. */
  register(connection: WorkerConnection, subscription: SubscriptionId): StagedChange;
  /** The worker is no longer registered, and its socket stays open. */
  unregister(connection: WorkerConnection): StagedChange;
  /** The socket has closed. The late close of a superseded one leaves its successor registered. */
  disconnect(connection: WorkerConnection): void;
  isActive(worker: WorkerId): boolean;
  isAnyActive(): boolean;
  /** Null when this is not the registered socket of the worker. */
  subscriptionOf(connection: WorkerConnection): SubscriptionId | null;
  isSuperseded(connection: WorkerConnection): boolean;
  hasClosed(connection: WorkerConnection): boolean;
  /** Best effort, to one worker or to all. */
  notify(type: WorkerNotificationPayload["type"], worker?: WorkerId): void;
}

/** At most `limit` announcements within any `interval` seconds. */
export interface AnnouncementRate {
  readonly limit: number;
  readonly interval: number;
}
