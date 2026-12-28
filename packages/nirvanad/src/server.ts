import { createHash, timingSafeEqual } from "node:crypto";
import { isOversized, MAX_REQUEST_BYTES, oversizedReply, unauthorizedReply } from "@nirvana/wire";
import type { WireReply, WorkerId } from "@nirvana/wire";
import type { Config } from "./config.ts";
import { CHECKPOINT_PATH, transferCheckpoint } from "./features/checkpoints";
import { disconnect, isSuperseded } from "./features/connections";
import { findWorkerByToken } from "./features/workers";
import { createAdminRpc, createWorkerRpc } from "./rpc.ts";

/** An oversized request up to this length is refused with its id. A longer one is not read to its end. */
const MAX_READ_BYTES = 2 * MAX_REQUEST_BYTES;

type Caller = { readonly role: "admin" } | { readonly role: "worker"; readonly worker: WorkerId };
type Peer = Caller & { readonly origin: string };

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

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

export function serve({ hostname, port, adminToken, leases }: Config): Bun.Server<Peer> {
  const adminHash = sha256(adminToken);
  const adminRpc = createAdminRpc(leases);
  const workerRpc = createWorkerRpc(leases);

  const callerOf = ({ headers }: Request): Caller | null => {
    const token = /^Bearer +(?<token>\S+)$/iu.exec(headers.get("authorization") ?? "")?.groups?.token;
    if (token === undefined) return null;
    if (timingSafeEqual(sha256(token), adminHash)) return { role: "admin" };
    const worker = findWorkerByToken(token);
    return worker === undefined ? null : { role: "worker", worker };
  };

  const answer = (text: string | null, receive: (text: string) => Promise<WireReply>): WireReply | Promise<WireReply> => {
    if (text === null || isOversized(text)) return oversizedReply(text);
    return receive(text);
  };

  return Bun.serve<Peer>({
    hostname,
    port,
    development: false,
    // A checkpoint is far larger than what Bun allows by default. Each route has its own limit.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    async fetch(request, server) {
      const { pathname, origin } = new URL(request.url);
      if (pathname.startsWith(CHECKPOINT_PATH)) return transferCheckpoint(request);
      if (pathname === "/healthz" && request.method === "GET") return Response.json({ status: "ok" });
      if (pathname !== "/rpc") return new Response(null, { status: 404 });

      const caller = callerOf(request);
      // Workers have no HTTP endpoint.
      if (!caller || (request.method === "POST" && caller.role !== "admin")) return toResponse(unauthorizedReply());
      if (request.method === "POST") return toResponse(await answer(await readText(request), (text) => adminRpc.receive(text, null)));
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
      if (server.upgrade(request, { data: { ...caller, origin } })) return undefined;
      return new Response(null, { status: 426, headers: { Upgrade: "websocket" } });
    },
    websocket: {
      maxPayloadLength: MAX_READ_BYTES,
      // The control plane probes no worker: the pings of the worker keep its socket open.
      sendPings: false,
      async message(socket, message) {
        const { data } = socket;
        if (isSuperseded(socket)) return;
        try {
          // A binary frame is not JSON.
          const { text } = await answer(typeof message === "string" ? message : "", (request) =>
            data.role === "admin"
              ? adminRpc.receive(request, null)
              : workerRpc.receive(request, { worker: data.worker, socket, origin: data.origin }),
          );
          socket.send(text);
        } catch (error) {
          console.error("A frame could not be answered:", error);
          socket.close(1011);
        }
      },
      close(socket) {
        const { data } = socket;
        if (data.role === "worker") disconnect({ worker: data.worker, socket, origin: data.origin });
      },
    },
  });
}
