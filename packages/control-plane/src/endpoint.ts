import { MAX_REQUEST_BYTES, oversizedReply, unauthorizedReply } from "@nirvana/wire";
import type { WireReply } from "@nirvana/wire";
import type { ControlPlane, WorkerAttachment, WorkerSession } from "./control-plane.ts";
import { CHECKPOINT_PATH, type CheckpointStore } from "./features/checkpoints";
import type { Log } from "./lib/log.ts";

/** An oversized request up to this length is refused with its id. A longer one is not read to its end. */
export const MAX_READ_BYTES = 2 * MAX_REQUEST_BYTES;

export interface EndpointSocket {
  send(text: string): void;
  close(code: number, reason?: string): void;
}

/** Who is at the other end of a socket, whose token was accepted. */
export interface EndpointPeer {
  readonly worker: WorkerAttachment | null;
  opened(socket: EndpointSocket): void;
  /** Null stands for a frame that is not text. */
  received(frame: string | null): Promise<void>;
  closed(): void;
}

export interface Endpoint {
  restore(worker: WorkerAttachment | null, origin: string, adminToken: string): Promise<EndpointPeer | null>;
  /** `upgrade` makes a socket of the request, or returns false. There is no response when it has. */
  fetch(request: Request, upgrade: (peer: EndpointPeer, token: string) => boolean): Promise<Response | undefined>;
}

const toResponse = ({ text, httpStatus }: WireReply): Response =>
  new Response(text, { status: httpStatus, headers: { "Content-Type": "application/json" } });

/** Null when the body is longer than what is read. */
async function readText({ headers, body }: Request): Promise<string | null> {
  if (Number(headers.get("content-length") ?? 0) > MAX_READ_BYTES) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > MAX_READ_BYTES) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

const tokenOf = ({ headers }: Request): string | null =>
  /^Bearer +(?<token>\S+)$/iu.exec(headers.get("authorization") ?? "")?.groups?.token ?? null;

/** What the control plane answers over HTTP and WebSocket (docs/design/wire-v0.md), whatever server it is behind. */
export function createEndpoint({
  control,
  checkpoints,
  log,
}: {
  readonly control: ControlPlane;
  readonly checkpoints?: CheckpointStore;
  readonly log: Log;
}): Endpoint {
  /** Null when the token is not that of the admin or of a worker. */
  async function admit(identity: string | WorkerAttachment, origin: string): Promise<EndpointPeer | null> {
    let socket: EndpointSocket | null = null;
    let session: WorkerSession | null;
    if (typeof identity === "string" && control.isAdmin(identity)) {
      session = null;
    } else {
      const peer = {
        origin,
        send: (message: string) => socket?.send(message),
        close: (code: number, reason: string) => socket?.close(code, reason),
      };
      session = typeof identity === "string" ? await control.connect(identity, peer) : control.restore(identity, peer);
      if (!session) return null;
    }
    return {
      get worker() {
        return session?.attachment ?? null;
      },
      opened(opened) {
        socket = opened;
      },
      async received(frame) {
        try {
          // What is not text is not JSON either.
          const text = session ? await session.receive(frame ?? "") : (await control.admin(String(identity), frame ?? "")).text;
          if (text !== null) socket?.send(text);
        } catch (error) {
          log("error", "A frame could not be answered:", error instanceof Error ? error : new Error(String(error)));
          socket?.close(1011);
        }
      },
      closed: () => session?.disconnect(),
    };
  }

  return {
    restore: (worker, origin, adminToken) => admit(worker ?? adminToken, origin),
    async fetch(request, upgrade) {
      const { pathname, origin } = new URL(request.url);
      if (checkpoints && pathname.startsWith(CHECKPOINT_PATH)) return checkpoints.transfer(request);
      if (pathname === "/healthz" && request.method === "GET") return Response.json({ status: "ok" });
      if (pathname !== "/rpc") return new Response(null, { status: 404 });

      const token = tokenOf(request);
      if (token === null) return toResponse(unauthorizedReply());
      if (request.method === "POST") {
        // Workers have no HTTP endpoint.
        if (!control.isAdmin(token)) return toResponse(unauthorizedReply());
        const text = await readText(request);
        return toResponse(text === null ? oversizedReply(null) : await control.admin(token, text));
      }
      const peer = await admit(token, origin);
      if (!peer) return toResponse(unauthorizedReply());
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
      if (upgrade(peer, token)) return undefined;
      return new Response(null, { status: 426, headers: { Upgrade: "websocket" } });
    },
  };
}
