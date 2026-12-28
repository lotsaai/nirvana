import type { ClientRequest, IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { setImmediate } from "node:timers/promises";
import { createWirePeer, parseUpgradeRefusal, WireViolation } from "@nirvana/wire";
import type {
  MethodName,
  Params,
  Refusal,
  RequestId,
  Result,
  SubscriptionId,
  WireResponse,
  WorkerNotification,
  WorkerNotificationPayload,
} from "@nirvana/wire";
import WebSocket from "ws";
import { authorization, type ClientOptions, type ControlPlaneMethod } from "./http-client.ts";
import { DEFAULT_TIMEOUT_MS, RecordLog, type WaitOptions, within } from "./waiting.ts";

export interface SocketClientOptions extends ClientOptions {
  /** How long a call waits for its response. */
  readonly callTimeoutMs?: number;
}

export interface SocketClose {
  readonly code: number;
  readonly reason: string;
}

/** The control plane answered the upgrade request with an HTTP response. */
export class UpgradeRefused extends Error {
  override readonly name = "UpgradeRefused";
  readonly status: number;
  /** Null when the body is not a JSON-RPC message, such as that of a proxy. */
  readonly refusal: Refusal<-32000> | null;
  /** As it was received. It may hold secrets, so the message does not repeat it. */
  readonly body: string;

  constructor(status: number, refusal: Refusal<-32000> | null, body: string) {
    super(`the upgrade was refused with HTTP ${status}: ${refusal?.data.reason ?? "no JSON-RPC refusal"}`);
    this.status = status;
    this.refusal = refusal;
    this.body = body;
  }
}

export class SocketClosed extends Error {
  override readonly name = "SocketClosed";
  readonly close: SocketClose;

  constructor(close: SocketClose) {
    super(`the socket is closed: ${close.code} ${close.reason}`);
    this.close = close;
  }
}

/** The close code that this client uses when the control plane broke the contract. */
export const VIOLATION_CLOSE_CODE = 4400;

/**
 * Calls the control plane over `GET /rpc`, and receives its notifications. The first thing that breaks the wire contract
 * ends the client: every pending and later call rejects with the WireViolation, and the socket is closed.
 */
export class SocketClient {
  /** Settles when the socket has closed, whoever closed it. */
  readonly closed: Promise<SocketClose>;
  readonly #options: SocketClientOptions;
  readonly #socket: WebSocket;
  readonly #notifications = new RecordLog<WorkerNotification>();
  readonly #peer = createWirePeer<ControlPlaneMethod>({
    send: (text) => {
      this.#trace("sent", text);
      this.#socket.send(text);
    },
    onNotification: (notification) => {
      if (notification.subscription !== this.#subscription) {
        throw new WireViolation(`worker_notification: ${notification.subscription} is not the active subscription`);
      }
      this.#notifications.append(notification);
    },
  });
  #subscription: SubscriptionId | null = null;
  #failure: Error | null = null;
  /** Inbound frames are handled one after the other, and the close after all of them. */
  #inbound: Promise<void> = Promise.resolve();

  private constructor(options: SocketClientOptions, socket: WebSocket) {
    this.#options = options;
    this.#socket = socket;
    const { promise, resolve } = Promise.withResolvers<SocketClose>();
    this.closed = promise;
    socket.on("message", (data, isBinary) => this.#enqueue(() => this.#receive(data, isBinary)));
    // An error event without a listener would be thrown. The close that follows it reports the end of the socket.
    socket.on("error", () => {});
    socket.on("close", (code, reason) =>
      this.#enqueue(async () => {
        const close = { code, reason: reason.toString() };
        this.#fail(new SocketClosed(close));
        resolve(close);
      }),
    );
  }

  /** Rejects with UpgradeRefused when the control plane answers the upgrade request with anything but an upgrade. */
  static async open(options: SocketClientOptions): Promise<SocketClient> {
    if (options.token !== null) options.evidence.addSecret(options.token);
    const url = new URL("/rpc", options.url);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    // Not Bun's own WebSocket, which does not give the response to a refused upgrade.
    const socket = new WebSocket(url.href, { headers: authorization(options.token) });
    const client = new SocketClient(options, socket);
    const { promise: opened, resolve, reject } = Promise.withResolvers<SocketClient>();
    const onOpen = () => resolve(client);
    const onClose = (code: number, reason: Buffer) => reject(new SocketClosed({ code, reason: reason.toString() }));
    const onResponse = (_request: ClientRequest, response: IncomingMessage) => {
      text(response)
        .then((body) => {
          options.evidence.trace({ direction: "received", connection: options.label, transport: "http", frame: body });
          reject(readUpgradeRefusal(response.statusCode ?? 0, body));
        })
        .catch(reject);
    };
    socket.on("open", onOpen);
    socket.on("close", onClose);
    socket.on("unexpected-response", onResponse);
    try {
      return await within(opened, DEFAULT_TIMEOUT_MS, "WebSocket connection");
    } catch (error) {
      // Ends the handshake too, whose response may still be arriving.
      socket.terminate();
      throw error;
    } finally {
      socket.off("open", onOpen);
      socket.off("close", onClose);
      socket.off("unexpected-response", onResponse);
    }
  }

  /** The id of the active subscription. */
  get subscription(): SubscriptionId | null {
    return this.#subscription;
  }

  get notifications(): readonly WorkerNotification[] {
    return this.#notifications.items;
  }

  waitForNotification(type: WorkerNotificationPayload["type"], options?: WaitOptions): Promise<WorkerNotification> {
    return this.#notifications.waitFor(({ result }) => result.type === type, `notification ${type}`, options);
  }

  /** Rejects with RefusalError when the control plane refuses the call. */
  async call<M extends ControlPlaneMethod>(method: M, params: Params<M>, id?: RequestId): Promise<Result<M>> {
    if (this.#failure) throw this.#failure;
    const result = await this.#answered(method, this.#peer.call(method, params, id));
    this.#track(method, result);
    return result;
  }

  /** Sends the text as it is. A refusal is returned. */
  async raw<M extends ControlPlaneMethod>(method: M, text: string): Promise<WireResponse<M>> {
    if (this.#failure) throw this.#failure;
    const response = await this.#answered(method, this.#peer.raw(method, text));
    if (response.kind === "result") this.#track(method, response.result);
    return response;
  }

  async close(): Promise<void> {
    this.#socket.close(1000);
    await within(this.closed, DEFAULT_TIMEOUT_MS, "end of the closing handshake");
  }

  #answered<T>(method: MethodName, response: Promise<T>): Promise<T> {
    return within(response, this.#options.callTimeoutMs ?? DEFAULT_TIMEOUT_MS, `response to ${method}`);
  }

  #track(method: ControlPlaneMethod, result: Result<ControlPlaneMethod>): void {
    if (method === "worker_subscribe" && typeof result === "string") this.#subscription = result;
    if (method === "worker_unsubscribe" && result === true) this.#subscription = null;
  }

  #enqueue(handle: () => Promise<void>): void {
    this.#inbound = this.#inbound.then(async () => {
      await handle();
      // The caller of the answered call goes on first: a notification that follows an answer sees the new subscription.
      await setImmediate();
    });
  }

  async #receive(data: WebSocket.RawData, isBinary: boolean): Promise<void> {
    if (this.#failure) return;
    try {
      if (isBinary) {
        this.#trace("received", "[binary frame]");
        throw new WireViolation("inbound message: a binary frame");
      }
      const frame = data.toString();
      this.#trace("received", frame);
      await this.#peer.receive(frame);
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      this.#socket.close(VIOLATION_CLOSE_CODE, "wire violation");
    }
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    this.#subscription = null;
    this.#peer.fail(this.#failure);
    this.#notifications.fail(this.#failure);
  }

  #trace(direction: "sent" | "received", frame: string): void {
    const { evidence, label } = this.#options;
    evidence.trace({ direction, connection: label, transport: "websocket", frame });
  }
}

/** Throws WireViolation unless the unauthorized refusal and HTTP 401 come together (docs/design/wire-v0.md, 3). */
function readUpgradeRefusal(status: number, body: string): UpgradeRefused {
  const refusal = parseUpgradeRefusal(body);
  if ((status === 401) !== (refusal !== null)) {
    throw new WireViolation(`refused upgrade: HTTP ${status} with ${refusal?.data.reason ?? "no JSON-RPC refusal"}`);
  }
  return new UpgradeRefused(status, refusal, body);
}
