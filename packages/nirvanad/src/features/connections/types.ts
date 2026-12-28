import type { SubscriptionId, WorkerId } from "@nirvana/wire";

export type WorkerSocket = Pick<Bun.ServerWebSocket, "send" | "close">;

/** One open socket of a worker, registered or not. */
export interface WorkerConnection {
  readonly worker: WorkerId;
  readonly socket: WorkerSocket;
  /** The base URL under which the worker reached the control plane. */
  readonly origin: string;
}

export interface Registration {
  readonly socket: WorkerSocket;
  readonly subscription: SubscriptionId;
}

/** At most `limit` announcements within any `interval` seconds. */
export interface AnnouncementRate {
  readonly limit: number;
  readonly interval: number;
}
