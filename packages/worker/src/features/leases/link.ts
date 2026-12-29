import { type Time, within } from "../../lib/timing.ts";
import type { ControlLink } from "./types.ts";

/** What happens to a socket. A frame that is not text is null. */
export interface SocketEvents {
  opened(): void;
  received(text: string | null): void;
  ponged(): void;
  closed(reason: string): void;
}

export interface RawSocket {
  send(text: string): void;
  ping(): void;
  /** Ends it here at once, without waiting for the other side. */
  terminate(): void;
}

/** Nothing is reported before it has returned. */
export type OpenSocket = (url: string, token: string, events: SocketEvents) => RawSocket;

/** Intervals and timeouts are in milliseconds. */
export interface LinkSettings {
  readonly controlUrl: string;
  readonly timeout: number;
  readonly pingInterval: number;
  readonly pongTimeout: number;
}

/** Connects over a WebSocket, which it pings to notice that the other side has gone. */
export const createControlLink = (
  { controlUrl, timeout, pingInterval, pongTimeout }: LinkSettings,
  { open, time }: { readonly open: OpenSocket; readonly time: Time },
): ControlLink => ({
  async connect(token) {
    const url = new URL("/rpc", controlUrl);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const opened = Promise.withResolvers<null>();
    const { readable: incoming, writable } = new TransformStream<string, string>(undefined, undefined, {
      highWaterMark: Number.POSITIVE_INFINITY,
    });
    const messages = writable.getWriter();
    messages.closed.catch(() => {});
    let isOpen = true;
    let cancelPing = (): void => {};
    let cancelPong: (() => void) | null = null;

    const close = (reason: string): void => {
      if (!isOpen) return;
      isOpen = false;
      cancelPing();
      cancelPong?.();
      socket.terminate();
      opened.reject(new Error(reason));
      messages.abort(new Error(reason)).catch(() => {});
    };
    const pingLater = (): void => {
      cancelPing = time.after(pingInterval / 1000, () => {
        socket.ping();
        cancelPong ??= time.after(pongTimeout / 1000, () => close(`no pong within ${pongTimeout} ms`));
        pingLater();
      });
    };
    const socket = open(url.href, token, {
      opened() {
        if (!isOpen) return;
        pingLater();
        opened.resolve(null);
      },
      ponged() {
        cancelPong?.();
        cancelPong = null;
      },
      received(text) {
        if (isOpen) messages.write(text ?? "").catch(() => {});
      },
      closed: close,
    });

    try {
      await within(time, opened.promise, timeout, "connection");
    } catch (error) {
      close(error instanceof Error ? error.message : String(error));
      throw error;
    }
    return { send: (text) => socket.send(text), incoming, close: () => close("closed by the worker") };
  },
});
