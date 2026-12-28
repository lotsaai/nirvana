import { createWirePeer } from "@nirvana/wire";
import type { WirePeer, WorkerMethod, WorkerNotification } from "@nirvana/wire";
import WebSocket from "ws";
import { within } from "../../lib/timing.ts";
import type { LeaseSettings } from "./types.ts";

/**
 * Why something was stopped that a worker only does while it is connected and has the lease. It says nothing about what
 * was stopped. Whatever fails by itself in that time fails with an error of its own.
 */
export class Interrupted extends Error {
  override readonly name = "Interrupted";
}

/** One socket to the control plane. Whatever happens to it later than its close has no effect on its successor. */
export interface WorkerSocket {
  readonly peer: WirePeer<WorkerMethod>;
  readonly closed: Promise<null>;
  /** Aborted at once when it closes. */
  readonly ended: AbortSignal;
  isOpen(): boolean;
  /** Ends it here at once, without waiting for the other side. The first reason counts. */
  close(reason: string): void;
}

export async function openSocket(
  { controlUrl, token, retry, pingInterval, pongTimeout }: LeaseSettings,
  onNotification: (notification: WorkerNotification) => void,
): Promise<WorkerSocket> {
  const url = new URL("/rpc", controlUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  const socket = new WebSocket(url.href, { headers: { Authorization: `Bearer ${token}` } });
  const opened = Promise.withResolvers<null>();
  const closed = Promise.withResolvers<null>();
  const ended = new AbortController();
  let isOpen = true;
  let pongTimer: Timer | undefined;

  const peer = createWirePeer<WorkerMethod>({
    send: (text) => {
      if (!isOpen) throw new Error("the socket is closed");
      socket.send(text);
    },
    onNotification,
  });
  const pingTimer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.ping();
    pongTimer ??= setTimeout(() => close(`no pong within ${pongTimeout} ms`), pongTimeout);
  }, pingInterval);
  const close = (reason: string): void => {
    if (!isOpen) return;
    isOpen = false;
    ended.abort(new Interrupted(`disconnected: ${reason}`));
    clearInterval(pingTimer);
    clearTimeout(pongTimer);
    console.log(`The socket is closed: ${reason}`);
    socket.terminate();
    peer.fail(new Error(reason));
    opened.reject(new Error(reason));
    closed.resolve(null);
  };

  socket.on("open", () => opened.resolve(null));
  socket.on("pong", () => {
    clearTimeout(pongTimer);
    pongTimer = undefined;
  });
  socket.on("message", (data, isBinary) => {
    if (!isOpen) return;
    // A binary frame is not JSON, which the peer says.
    peer.receive(isBinary ? "" : data.toString()).catch((error: Error) => close(error.message));
  });
  socket.on("error", (error) => close(error.message));
  socket.on("close", (code, reason) => close(`${code} ${reason.toString()}`));

  try {
    await within(opened.promise, retry.timeout, "connection");
  } catch (error) {
    close(error instanceof Error ? error.message : String(error));
    throw error;
  }
  return { peer, closed: closed.promise, ended: ended.signal, isOpen: () => isOpen, close };
}
