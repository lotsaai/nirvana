import { createWirePeer } from "@nirvana/wire";
import type { Params, Result, WorkerMethod, WorkerNotification } from "@nirvana/wire";
import type { Log } from "../../lib/log.ts";
import type { ControlLink } from "./types.ts";

/**
 * Why something was stopped that a worker only does while it is connected and has the lease. It says nothing about what
 * was stopped. Whatever fails by itself in that time fails with an error of its own.
 */
export class Interrupted extends Error {
  override readonly name = "Interrupted";
}

/** One socket to the control plane. Whatever happens to it later than its close has no effect on its successor. */
export interface WorkerSocket {
  call<M extends WorkerMethod>(method: M, params: Params<M>): Promise<Result<M>>;
  readonly closed: Promise<null>;
  /** Aborted at once when it closes. */
  readonly ended: AbortSignal;
  isOpen(): boolean;
  /** Ends it here at once, without waiting for the other side. The first reason counts. */
  close(reason: string): void;
}

export async function openSocket(
  { link, log }: { readonly link: ControlLink; readonly log: Log },
  token: string,
  onNotification: (notification: WorkerNotification) => void,
): Promise<WorkerSocket> {
  const connection = await link.connect(token);
  const closed = Promise.withResolvers<null>();
  const ended = new AbortController();
  let isOpen = true;
  /** The id of the last request, which only has to differ from the others on this socket. */
  let lastId = 0;

  const peer = createWirePeer<WorkerMethod>({
    send: (text) => {
      if (!isOpen) throw new Error("the socket is closed");
      connection.send(text);
    },
    onNotification,
  });
  const close = (reason: string): void => {
    if (!isOpen) return;
    isOpen = false;
    ended.abort(new Interrupted(`disconnected: ${reason}`));
    log("info", `The socket is closed: ${reason}`);
    connection.close();
    peer.fail(new Error(reason));
    closed.resolve(null);
  };
  const read = async (): Promise<void> => {
    for await (const text of connection.incoming) {
      if (!isOpen) return;
      // Not waited for, because an answer is only through when its call is.
      peer.receive(text).catch((error: Error) => close(error.message));
    }
    close("the connection has ended");
  };
  read().catch((error: Error) => close(error.message));

  return {
    call(method, params) {
      lastId += 1;
      return peer.call(method, params, lastId);
    },
    closed: closed.promise,
    ended: ended.signal,
    isOpen: () => isOpen,
    close,
  };
}
