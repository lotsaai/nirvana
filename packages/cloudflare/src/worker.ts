import type * as CF from "@cloudflare/workers-types";
import { createHash } from "node:crypto";
import { createControlPlane, createEndpoint, DEFAULT_LEASES, type Endpoint, type EndpointPeer, maxDuration } from "@nirvana/control-plane";
import { consoleLog as log, positiveInteger, required, systemTime as time } from "@nirvana/runtime";
import { compile, refTo } from "@nirvana/wire";
import { type CheckpointBindings, checkpoints } from "./checkpoints.ts";
import { openStorage } from "./storage";

declare const WebSocketPair: typeof CF.WebSocketPair;
declare const Response: typeof CF.Response;

interface Bindings extends CheckpointBindings {
  readonly CONTROL: CF.DurableObjectNamespace;
  readonly NIRVANA_ADMIN_TOKEN: string;
  readonly NIRVANA_RELEASE?: string;
  readonly NIRVANA_LEASE_TTL_SECONDS?: string;
  readonly NIRVANA_CHECKPOINT_URL_TTL_SECONDS?: string;
  readonly NIRVANA_NOTIFY_LIMIT?: string;
  readonly NIRVANA_NOTIFY_INTERVAL_SECONDS?: string;
}

type Attachment = { readonly origin: string } & (
  | { readonly worker: NonNullable<EndpointPeer["worker"]> }
  | { readonly worker: null; readonly adminTokenHash: string }
);

const attachmentRule = compile<Attachment>({
  type: "object",
  required: ["origin", "worker"],
  oneOf: [
    {
      required: ["adminTokenHash"],
      properties: { origin: { type: "string" }, worker: { type: "null" }, adminTokenHash: { type: "string" } },
      additionalProperties: false,
    },
    {
      properties: {
        origin: { type: "string" },
        worker: {
          type: "object",
          required: ["worker", "subscription"],
          properties: { worker: refTo("UuidV7"), subscription: { anyOf: [refTo("NonEmptyString"), { type: "null" }] } },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
  ],
});

function attachmentOf<T>(value: T): Attachment | null {
  if (!attachmentRule.Check(value)) return null;
  const url = URL.parse(value.origin);
  return url && (url.protocol === "https:" || url.protocol === "http:") && url.origin === value.origin ? value : null;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function objectTime(ctx: CF.DurableObjectState): typeof time {
  return {
    now: time.now,
    after(seconds, action) {
      const { promise, resolve } = Promise.withResolvers<null>();
      const cancel = time.after(seconds, () => {
        try {
          action();
        } finally {
          resolve(null);
        }
      });
      ctx.waitUntil(promise);
      return () => {
        cancel();
        resolve(null);
      };
    },
  };
}

function settings(env: Bindings) {
  const values = {
    NIRVANA_ADMIN_TOKEN: env.NIRVANA_ADMIN_TOKEN,
    NIRVANA_LEASE_TTL_SECONDS: env.NIRVANA_LEASE_TTL_SECONDS,
    NIRVANA_CHECKPOINT_URL_TTL_SECONDS: env.NIRVANA_CHECKPOINT_URL_TTL_SECONDS,
    NIRVANA_NOTIFY_LIMIT: env.NIRVANA_NOTIFY_LIMIT,
    NIRVANA_NOTIFY_INTERVAL_SECONDS: env.NIRVANA_NOTIFY_INTERVAL_SECONDS,
  };
  const max = maxDuration(time.now());
  return {
    adminToken: required(values, "NIRVANA_ADMIN_TOKEN"),
    leases: {
      leaseTtl: positiveInteger(values, "NIRVANA_LEASE_TTL_SECONDS", DEFAULT_LEASES.leaseTtl, max),
      checkpointUrlTtl: positiveInteger(values, "NIRVANA_CHECKPOINT_URL_TTL_SECONDS", DEFAULT_LEASES.checkpointUrlTtl, 604800),
      announcements: {
        limit: positiveInteger(values, "NIRVANA_NOTIFY_LIMIT", DEFAULT_LEASES.announcements.limit),
        interval: positiveInteger(values, "NIRVANA_NOTIFY_INTERVAL_SECONDS", DEFAULT_LEASES.announcements.interval, max),
      },
    },
  };
}

export class ControlObject {
  readonly #release: string | undefined;
  readonly #ctx: CF.DurableObjectState;
  readonly #peers = new WeakMap<CF.WebSocket, EndpointPeer>();
  readonly #endpoint: Promise<Endpoint>;

  constructor(ctx: CF.DurableObjectState, env: Bindings) {
    this.#ctx = ctx;
    this.#release = env.NIRVANA_RELEASE;
    this.#endpoint = ctx.blockConcurrencyWhile(async () => {
      const storage = await openStorage(ctx.storage);
      const control = createControlPlane(settings(env), { ...storage, checkpoints: checkpoints(env), time: objectTime(ctx), log });
      const endpoint = createEndpoint({ control, log });
      let adminTokenHash: string | undefined;
      for (const socket of ctx.getWebSockets()) {
        if (socket.readyState !== WebSocket.OPEN) continue;
        const attachment = attachmentOf(socket.deserializeAttachment());
        if (
          !attachment ||
          (attachment.worker === null && attachment.adminTokenHash !== (adminTokenHash ??= hashToken(env.NIRVANA_ADMIN_TOKEN)))
        ) {
          socket.close(1008, "unauthorized");
          continue;
        }
        const peer = await endpoint.restore(attachment.worker, attachment.origin, env.NIRVANA_ADMIN_TOKEN);
        if (peer) this.#attach(socket, peer);
        else socket.close(1008, "unauthorized");
      }
      return endpoint;
    });
  }

  #attach(socket: CF.WebSocket, peer: EndpointPeer): void {
    this.#peers.set(socket, peer);
    peer.opened(socket);
  }

  async fetch(request: Request): Promise<Response | CF.Response> {
    const endpoint = await this.#endpoint;
    let upgrade: CF.Response | undefined;
    const response = await endpoint.fetch(request, (peer, token) => {
      if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return false;
      const { 0: client, 1: socket } = new WebSocketPair();
      this.#ctx.acceptWebSocket(socket);
      const origin = new URL(request.url).origin;
      const worker = peer.worker;
      const attachment: Attachment = worker ? { origin, worker } : { origin, worker, adminTokenHash: hashToken(token) };
      socket.serializeAttachment(attachment);
      this.#attach(socket, peer);
      const init = { status: 101, webSocket: client };
      upgrade = new Response(null, init);
      return true;
    });
    if (response) {
      if (this.#release && new URL(request.url).pathname === "/healthz") response.headers.set("Nirvana-Release", this.#release);
      return response;
    }
    if (!upgrade) throw new Error("WebSocket upgrade did not return a response");
    return upgrade;
  }

  async webSocketMessage(socket: CF.WebSocket, message: string | ArrayBuffer): Promise<void> {
    const peer = this.#peers.get(socket);
    if (!peer || socket.readyState !== WebSocket.OPEN) return;
    const before = peer.worker?.subscription;
    await peer.received(typeof message === "string" ? message : null);
    const worker = peer.worker;
    if (worker && socket.readyState === WebSocket.OPEN && before !== worker.subscription) {
      const attachment = attachmentOf(socket.deserializeAttachment());
      if (!attachment?.worker) return socket.close(1008, "unauthorized");
      socket.serializeAttachment({ origin: attachment.origin, worker } satisfies Attachment);
    }
  }

  webSocketClose(socket: CF.WebSocket): void {
    this.#peers.get(socket)?.closed();
    this.#peers.delete(socket);
  }

  webSocketError(socket: CF.WebSocket): void {
    this.webSocketClose(socket);
    socket.close(1011);
  }
}

export default {
  fetch(request: CF.Request, env: Bindings) {
    const { pathname } = new URL(request.url);
    if (pathname === "/rpc" || pathname === "/healthz" || (env.LOCAL_R2 && pathname.startsWith("/cdn-cgi/local/r2/s3/"))) {
      return env.CONTROL.getByName("control").fetch(request);
    }
    return new Response(null, { status: 404 });
  },
};
