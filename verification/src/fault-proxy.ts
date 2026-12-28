import { connect, createServer, type Server, type Socket } from "node:net";
import { executionId, refuse } from "@nirvana/wire";
import type { ExecutionId, Params, RequestId, WorkerMethod } from "@nirvana/wire";
import WebSocket from "ws";
import type { Evidence } from "./evidence.ts";
import { RecordLog, type WaitOptions } from "./waiting.ts";

/** What happens to one call, and to its answer. */
export type CallFault =
  /** The control plane sees the call when `until` settles. */
  | { readonly kind: "hold_call"; readonly until: Promise<null> }
  /** The control plane handles the call, and its answer gets lost. */
  | { readonly kind: "lose_response" }
  /** The control plane handles the call. Its answer arrives when `until` settles. */
  | { readonly kind: "hold_response"; readonly until: Promise<null> }
  /** The control plane handles the call, and the connection is lost before its answer. */
  | { readonly kind: "drop_connection" }
  /** The control plane does not see the call, which is answered with a transient error. */
  | { readonly kind: "transient_error" };

/**
 * What happens to one checkpoint request. After a 403 its URL stays refused, as that of one that has expired. `abort`
 * ends the connection in the middle of the transfer.
 */
export type TransferFault = 400 | 403 | 503 | "abort";

type CheckpointOperation = "PUT" | "GET";

type MethodCall = { [M in WorkerMethod]: { readonly method: M; readonly params: Params<M> } }[WorkerMethod];
type CallFrame = MethodCall & { readonly id?: RequestId };

export type ObservedCall = MethodCall & {
  /** Counts the WebSocket connections, from 1. */
  readonly connection: number;
  /** The code of the refusal, or null for a result. Undefined until the control plane has answered. */
  refusal?: number | null;
};

export interface ObservedTransfer {
  readonly operation: CheckpointOperation;
  readonly execution: ExecutionId;
  /** With its signature, so that a test can tell whether a retry used a new URL. */
  readonly url: string;
  readonly status: number | "abort";
}

export interface FaultProxyOptions {
  /** The base HTTP URL of the real control plane. */
  readonly upstream: string;
  readonly evidence: Evidence;
  /** Is told of every execution that the control plane grants, also when the grant gets lost on its way. */
  readonly onGrant?: (execution: ExecutionId) => void;
}

/** What the proxy reads of a frame of the control plane. */
interface AnswerFrame {
  readonly id?: RequestId;
  readonly error?: { readonly code: number };
  readonly result?: { readonly leases?: readonly { readonly execution_id?: ExecutionId }[] };
}

type CallOf<M extends WorkerMethod> = Extract<ObservedCall, { readonly method: M }>;

interface Link {
  readonly number: number;
  readonly upstream: WebSocket;
  /** What the upstream sent before the downstream was there. */
  readonly early: string[];
  downstream: Bun.ServerWebSocket<Link> | null;
  readonly unanswered: Map<RequestId, { readonly call: ObservedCall; readonly fault: CallFault | null }>;
}

const CHECKPOINTS = "/checkpoints/";

/** A pair of TCP sockets, whose bytes go through as long as the network is not frozen. */
interface Pipe {
  readonly outer: Socket;
  readonly inner: Socket;
}

/**
 * Stands between a worker and a real control plane, and passes everything on. It has no idea of the protocol: it only
 * observes, and breaks what a network and an object storage can break.
 *
 * There are two parts. The outer one passes on bytes, so that it can also swallow the control frames of a WebSocket. The
 * inner one understands HTTP and frames.
 */
export class FaultProxy {
  readonly #upstream: string;
  readonly #evidence: Evidence;
  readonly #onGrant: FaultProxyOptions["onGrant"];
  readonly #calls = new RecordLog<ObservedCall>();
  readonly #transfers = new RecordLog<ObservedTransfer>();
  readonly #uploads = new Map<ExecutionId, Uint8Array>();
  readonly #callFaults: { readonly method: WorkerMethod; readonly fault: CallFault }[] = [];
  readonly #transferFaults: Record<CheckpointOperation, TransferFault[]> = { PUT: [], GET: [] };
  readonly #refusedUrls = new Set<string>();
  readonly #pipes = new Set<Pipe>();
  readonly #inner: Bun.Server<Link>;
  #outer: Server | null = null;
  #port = 0;
  #connections = 0;
  #accepted = 0;
  #isFrozen = false;

  private constructor({ upstream, evidence, onGrant }: FaultProxyOptions) {
    this.#upstream = new URL(upstream).origin;
    this.#evidence = evidence;
    this.#onGrant = onGrant;
    this.#inner = Bun.serve<Link>({
      hostname: "127.0.0.1",
      port: 0,
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      fetch: (request, server) => this.#answer(request, server),
      websocket: {
        maxPayloadLength: 64 * 1024 ** 2,
        sendPings: false,
        open: (socket) => {
          const link = socket.data;
          link.downstream = socket;
          for (const frame of link.early.splice(0)) this.#fromUpstream(link, frame);
          if (link.upstream.readyState !== WebSocket.OPEN) socket.close();
        },
        message: (socket, message) => this.#fromWorker(socket.data, message),
        close: ({ data }) => data.upstream.terminate(),
      },
    });
  }

  static async start(options: FaultProxyOptions): Promise<FaultProxy> {
    const proxy = new FaultProxy(options);
    await proxy.goOnline();
    return proxy;
  }

  /** The value of NIRVANA_CONTROL_URL. It stays the same after `goOffline`. */
  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  /** How many TCP connections were made, also while nothing got through. */
  get acceptedConnections(): number {
    return this.#accepted;
  }

  /** Every call of the worker, those that a fault has hit included. */
  get calls(): readonly ObservedCall[] {
    return this.#calls.items;
  }

  get transfers(): readonly ObservedTransfer[] {
    return this.#transfers.items;
  }

  callsOf<M extends WorkerMethod>(method: M): CallOf<M>[] {
    return this.calls.filter((call): call is CallOf<M> => call.method === method);
  }

  waitForCall<M extends WorkerMethod>(method: M, options?: WaitOptions): Promise<CallOf<M>> {
    return this.#calls.waitFor((call): call is CallOf<M> => call.method === method, `call of ${method}`, options);
  }

  waitForTransfer(operation: CheckpointOperation, options?: WaitOptions): Promise<ObservedTransfer> {
    return this.#transfers.waitFor((transfer) => transfer.operation === operation, `${operation} of a checkpoint`, options);
  }

  /** The checkpoint that the object storage has accepted last for this execution. */
  uploaded(execution: ExecutionId): Uint8Array {
    const archive = this.#uploads.get(execution);
    if (!archive) throw new Error(`no checkpoint of ${execution} was uploaded`);
    return archive;
  }

  /** Hits the next call of this method that no earlier fault hits. */
  failNext(method: WorkerMethod, fault: CallFault): void {
    this.#callFaults.push({ method, fault });
  }

  /** Hits the next checkpoint requests of this operation, one after the other. */
  failTransfers(operation: CheckpointOperation, ...faults: readonly TransferFault[]): void {
    this.#transferFaults[operation].push(...faults);
  }

  /** Every connection stays open, but nothing gets through any more: no frame, no ping and no pong. */
  freeze(): void {
    this.#isFrozen = true;
  }

  /** What was sent in the meantime is lost, so the connections of before are cut. */
  thaw(): void {
    this.#isFrozen = false;
    this.dropConnections();
  }

  /** The present connections are lost, without a closing handshake. New ones are accepted. */
  dropConnections(): void {
    for (const { outer, inner } of this.#pipes) {
      outer.destroy();
      inner.destroy();
    }
  }

  /** The present connections are lost, and new ones are refused until `goOnline`. */
  async goOffline(): Promise<void> {
    const server = this.#outer;
    this.#outer = null;
    const { promise, resolve } = Promise.withResolvers<null>();
    if (server) server.close(() => resolve(null));
    else resolve(null);
    this.dropConnections();
    await promise;
  }

  async goOnline(): Promise<void> {
    if (this.#outer) return;
    const server = createServer((socket) => this.#connect(socket));
    this.#outer = server;
    const { promise, resolve, reject } = Promise.withResolvers<null>();
    server.once("error", reject);
    server.listen(this.#port, "127.0.0.1", () => resolve(null));
    await promise;
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("the proxy has no port");
    this.#port = address.port;
  }

  async stop(): Promise<void> {
    await this.goOffline();
    await this.#inner.stop(true);
  }

  #connect(outer: Socket): void {
    this.#accepted += 1;
    const inner = connect(Number(this.#inner.port), "127.0.0.1");
    const pipe = { outer, inner };
    this.#pipes.add(pipe);
    const join = (from: Socket, to: Socket) => {
      from.on("data", (bytes: Buffer) => {
        if (this.#isFrozen || to.destroyed) return;
        if (!to.write(bytes)) {
          from.pause();
          to.once("drain", () => from.resume());
        }
      });
      from.on("end", () => to.end());
      // The close that follows an error ends the other side.
      from.on("error", () => {});
      from.on("close", () => {
        to.destroy();
        this.#pipes.delete(pipe);
      });
    };
    join(outer, inner);
    join(inner, outer);
  }

  async #answer(request: Request, server: Bun.Server<Link>): Promise<Response | undefined> {
    const { pathname, search } = new URL(request.url);
    const target = `${this.#upstream}${pathname}${search}`;
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") return this.#upgrade(request, server, target);
    if (pathname.startsWith(CHECKPOINTS)) return this.#transfer(request, server, target);
    const headers = new Headers(request.headers);
    headers.delete("host");
    const init: RequestInit = { method: request.method, headers, redirect: "manual" };
    const response = await fetch(target, request.body ? { ...init, body: await request.bytes() } : init);
    return new Response(await response.bytes(), { status: response.status, headers: contentTypeOf(response) });
  }

  /** The worker is connected only when the control plane has accepted it. Otherwise it gets the refusal as it is. */
  async #upgrade(request: Request, server: Bun.Server<Link>, target: string): Promise<Response | undefined> {
    const authorization = request.headers.get("authorization");
    const upstream = new WebSocket(target.replace(/^http/u, "ws"), {
      headers: authorization === null ? {} : { Authorization: authorization },
    });
    this.#connections += 1;
    const link: Link = { number: this.#connections, upstream, early: [], downstream: null, unanswered: new Map() };
    const { promise, resolve } = Promise.withResolvers<Response | null>();
    upstream.on("open", () => resolve(null));
    upstream.on("unexpected-response", (_request, response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const headers = { "Content-Type": response.headers["content-type"] ?? "text/plain" };
        resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 502, headers }));
      });
    });
    upstream.on("error", () => resolve(new Response("the control plane cannot be reached", { status: 502 })));
    upstream.on("message", (data) => {
      const frame = data.toString();
      if (link.downstream) this.#fromUpstream(link, frame);
      else link.early.push(frame);
    });
    upstream.on("close", (code, reason) => {
      // Codes such as 1006 say how a connection ended, and cannot be sent.
      if (code >= 4000) link.downstream?.close(code, reason.toString());
      else link.downstream?.close();
    });
    const refused = await promise;
    if (refused) return refused;
    if (server.upgrade(request, { data: link })) return undefined;
    upstream.terminate();
    return new Response(null, { status: 426 });
  }

  #fromWorker(link: Link, frame: string | Buffer<ArrayBuffer>): void {
    const text = frame.toString();
    this.#trace(link, "received", text);
    // The control plane decides whether a frame is valid. One that is no request at all is passed on unobserved, as it is.
    const received = parseCall(text);
    if (received?.id === undefined) return link.upstream.send(frame);
    const { id, ...request } = received;
    const call: ObservedCall = { ...request, connection: link.number };
    const index = this.#callFaults.findIndex(({ method }) => method === call.method);
    const [hit] = index === -1 ? [] : this.#callFaults.splice(index, 1);
    const fault = hit?.fault ?? null;
    if (fault?.kind === "transient_error") {
      this.#toWorker(link, JSON.stringify({ jsonrpc: "2.0", id, error: refuse(-32603, "injected").refusal }));
    } else {
      link.unanswered.set(id, { call, fault });
      const forward = () => link.upstream.send(frame);
      if (fault?.kind === "hold_call") void fault.until.then(forward);
      else forward();
    }
    this.#calls.append(call);
  }

  #fromUpstream(link: Link, frame: string): void {
    const { id, error, result }: AnswerFrame = JSON.parse(frame);
    // The control plane signs its own address. Its signature is about the path, so the worker can come here instead.
    const text = frame.replaceAll(`${this.#upstream}${CHECKPOINTS}`, `${this.url}${CHECKPOINTS}`);
    const answered = id === undefined ? undefined : link.unanswered.get(id);
    if (!answered || id === undefined) return this.#toWorker(link, text);
    link.unanswered.delete(id);
    const { call, fault } = answered;
    call.refusal = error?.code ?? null;
    if (call.method === "lease_acquire") {
      for (const { execution_id } of result?.leases ?? []) if (execution_id !== undefined) this.#onGrant?.(execution_id);
    }
    if (fault?.kind === "lose_response") return;
    if (fault?.kind === "drop_connection") return link.downstream?.terminate();
    if (fault?.kind === "hold_response") void fault.until.then(() => this.#toWorker(link, text));
    else this.#toWorker(link, text);
  }

  #toWorker(link: Link, frame: string): void {
    this.#trace(link, "sent", frame);
    link.downstream?.send(frame);
  }

  async #transfer(request: Request, server: Bun.Server<Link>, target: string): Promise<Response> {
    const operation = request.method === "PUT" ? "PUT" : "GET";
    const execution = executionId(new URL(target).pathname.slice(CHECKPOINTS.length));
    const record = (status: ObservedTransfer["status"]) => {
      this.#transfers.append({ operation, execution, url: request.url, status });
      const line = `${new Date().toISOString()} ${operation} ${execution} ${status}\n`;
      this.#evidence.appendText("checkpoint-transfers.log", line);
    };
    const refuseWith = (status: number) => {
      record(status);
      return new Response("injected fault", { status });
    };
    if (this.#refusedUrls.has(request.url)) return refuseWith(403);
    const declared = request.headers.get("content-length");
    if (operation === "PUT" && declared === null) return refuseWith(411);
    const fault = this.#transferFaults[operation].shift();
    if (fault === 403) this.#refusedUrls.add(request.url);
    if (typeof fault === "number") return refuseWith(fault);
    if (fault === "abort") {
      if (operation === "PUT") await forwardPart(request, target, Number(declared));
      record(fault);
      const port = server.requestIP(request)?.port;
      for (const { outer, inner } of this.#pipes) if (inner.localPort === port) outer.destroy();
      return new Response(null, { status: 502 });
    }

    const body = operation === "PUT" ? await request.bytes() : null;
    const headers = { ...contentTypeOf(request), ...(declared !== null && { "Content-Length": declared }) };
    const response = await fetch(target, body ? { method: operation, headers, body } : { method: operation });
    const answer = await response.bytes();
    if (body && response.ok) this.#uploads.set(execution, body);
    record(response.status);
    return new Response(answer, { status: response.status, headers: contentTypeOf(response) });
  }

  #trace(link: Link, direction: "sent" | "received", frame: string): void {
    this.#evidence.trace({ direction, connection: `fault-proxy#${link.number}`, transport: "websocket", frame });
  }
}

/** Null for what is not a JSON object. */
function parseCall(text: string): CallFrame | null {
  try {
    const value: CallFrame | null = JSON.parse(text);
    return typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** Sends at most half of an upload to the control plane, and then breaks that connection. */
async function forwardPart(request: Request, target: string, length: number): Promise<void> {
  const first = await request.body?.getReader().read();
  const part = first?.value?.subarray(0, Math.ceil(length / 2)) ?? new Uint8Array();
  const { hostname, port, host, pathname, search } = new URL(target);
  const { "Content-Type": type = "" } = contentTypeOf(request);
  const head = [`PUT ${pathname}${search} HTTP/1.1`, `Host: ${host}`, `Content-Type: ${type}`, `Content-Length: ${length}`];
  const { promise: sent, resolve } = Promise.withResolvers<null>();
  const socket = connect(Number(port), hostname);
  socket.on("error", () => resolve(null));
  socket.write(`${head.join("\r\n")}\r\n\r\n`);
  socket.write(part, () => resolve(null));
  await sent;
  socket.destroy();
}

const contentTypeOf = ({ headers }: Request | Response): Record<string, string> => {
  const type = headers.get("content-type");
  return type === null ? {} : { "Content-Type": type };
};
