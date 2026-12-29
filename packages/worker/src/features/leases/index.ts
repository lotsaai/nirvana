export { Connection, HeldLease, LeaseLost, whileConfirmed, WorkerStopped } from "./service.ts";
export { Interrupted } from "./socket.ts";
export type { ControlConnection, ControlLink, LeaseSettings } from "./types.ts";
export { createControlLink, type LinkSettings, type OpenSocket, type RawSocket, type SocketEvents } from "./link.ts";
