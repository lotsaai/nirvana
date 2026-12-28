import {
  checkResultValid,
  createWireServer,
  notificationText,
  RefusalError,
  refuse,
  subscriptionId,
  timestamp,
  unauthorizedReply,
} from "@nirvana/wire";
import type {
  IdempotencyKey,
  JobPublishingParams,
  JobStartedResult,
  LeaseGrant,
  LeaseId,
  LeaseRenewEntry,
  Params,
  Result,
  SubscriptionId,
  WorkerId,
  WorkerMethod,
  WorkerNotificationPayload,
} from "@nirvana/wire";
import type { Evidence } from "./evidence.ts";
import type { FakeObjectStore } from "./fake-object-store.ts";
import { RecordLog, type WaitOptions } from "./waiting.ts";

/** The refusals of worker calls, and the transient error. */
export type WorkerRefusalCode = -32602 | -32001 | -32002 | -32003 | -32004 | -32005 | -32603;

type MaybePromise<T> = T | Promise<T>;

/** What happens to one call. */
export type ProgrammedAnswer<M extends WorkerMethod> =
  /** The socket is dropped, and the call has no effect. */
  | { readonly kind: "drop_unhandled" }
  | ((
      | { readonly kind: "default" }
      | { readonly kind: "result"; readonly result: Result<M> }
      | { readonly kind: "handler"; readonly handle: (params: Params<M>) => MaybePromise<Result<M>> }
      | { readonly kind: "refusal"; readonly code: WorkerRefusalCode }
    ) & {
      /** The call is handled when this settles. */
      readonly after?: Promise<void>;
      /** `lost` handles the call and never answers it. `drop` drops the socket instead of answering. */
      readonly delivery?: "answer" | "lost" | "drop";
    });

type MethodCall = { [M in WorkerMethod]: { readonly method: M; readonly params: Params<M> } }[WorkerMethod];

export type WorkerCall = MethodCall & {
  readonly worker: WorkerId;
  /** False when the call came on a socket without a subscription. */
  readonly isRegistered: boolean;
};

type CallOf<M extends WorkerMethod> = Extract<WorkerCall, { readonly method: M }>;

export interface FakeWorkerAccount {
  readonly id: WorkerId;
  readonly token: string;
}

export interface FakeControlPlaneOptions {
  readonly worker: FakeWorkerAccount;
  readonly otherWorkers?: readonly FakeWorkerAccount[];
  readonly evidence: Evidence;
  /**
   * Signs the checkpoint URLs of the default `lease_renew`, and has to have the checkpoint at the default
   * `job_publishing`. Without it, the URLs of the grant are returned again, and no checkpoint is looked for.
   */
  readonly store?: FakeObjectStore;
}

const LEASE_TTL_SECONDS = 30;
const NOTIFY_INTERVAL_SECONDS = 5;

interface Connection {
  readonly worker: WorkerId;
  readonly label: string;
  /** A superseded socket is still open until its peer has answered the close. */
  state: "open" | "superseded" | "closed";
}

type Socket = Bun.ServerWebSocket<Connection>;

interface Registration {
  readonly socket: Socket;
  readonly subscription: SubscriptionId;
}

interface InboundFrame {
  readonly socket: Socket;
  /** Set by the handler of the method, which only a valid request reaches. */
  call: MethodCall | null;
  delivery: "answer" | "lost" | "drop";
  /** Set when the frame made its socket the registered one of the worker. */
  subscribed: SubscriptionId | null;
}

interface HeldLease {
  readonly grant: LeaseGrant;
  readonly worker: WorkerId;
  /** `settled` is also a lease that was released without a result of this execution. */
  phase: "leased" | "running" | "publishing" | "cancelling" | "settled";
  /** The key of each report that was accepted. */
  startedBy: IdempotencyKey | null;
  publishedBy: IdempotencyKey | null;
  finishedBy: IdempotencyKey | null;
}

/** Publishing is immune to a cancel (docs/design/v0.md, 5.11). */
function cancel(lease: HeldLease): void {
  if (lease.phase === "leased" || lease.phase === "running") lease.phase = "cancelling";
}

const startOf = ({ phase }: HeldLease): JobStartedResult => ({ status: phase === "cancelling" ? "cancelling" : "ok" });

type Queues = { readonly [M in WorkerMethod]: ProgrammedAnswer<M>[] };
type WorkerHandlers = {
  /** The last one counts. */
  readonly [M in WorkerMethod]: ((params: Params<M>, socket: Socket) => MaybePromise<Result<M>>)[];
};
type Preconditions = {
  /** Throws the refusal of the protocol. Returns the answer to a repeated report, and null for a new call. */
  readonly [M in WorkerMethod]: (params: Params<M>, worker: WorkerId) => Result<M> | null;
};
type Effects = {
  readonly [M in WorkerMethod]: (params: Params<M>, result: Result<M>, frame: InboundFrame) => void;
};

/** The control plane as a worker sees it: WebSocket `/rpc`, on a loopback port. */
export class FakeControlPlane {
  readonly #options: FakeControlPlaneOptions;
  readonly #accounts: readonly FakeWorkerAccount[];
  readonly #registrations = new Map<WorkerId, Registration>();
  readonly #sockets = new Set<Socket>();
  readonly #calls = new RecordLog<WorkerCall>();
  readonly #subscriptions = new RecordLog<SubscriptionId>();
  readonly #invalidFrames: string[] = [];
  // What the plane has answered with success, whether that was a default or the test.
  readonly #leases = new Map<LeaseId, HeldLease>();
  readonly #queues: Queues = {
    worker_subscribe: [],
    worker_unsubscribe: [],
    lease_acquire: [],
    lease_renew: [],
    job_started: [],
    job_publishing: [],
    job_finished: [],
  };
  /** What the protocol refuses (docs/design/v0.md, 5.4), whatever the test answers. */
  readonly #preconditions: Preconditions = {
    worker_subscribe: () => null,
    worker_unsubscribe: () => null,
    lease_acquire: ({ slots, capacity }) => {
      if (slots > capacity) throw refuse(-32602, `${slots} slots of a capacity of ${capacity}`);
      return null;
    },
    lease_renew: ({ lease_ids }, worker) => {
      for (const id of lease_ids) this.#leaseOf(id, worker);
      return null;
    },
    job_started: (params, worker) => {
      const lease = this.#reported(params, worker);
      if (lease.phase === "settled") throw refuse(-32001);
      if (lease.startedBy === params.key) return startOf(lease);
      if (lease.startedBy !== null) throw refuse(-32602, "the execution was started with another key");
      if (lease.phase === "publishing") throw refuse(-32004, "the work of a takeover was started by another execution");
      return null;
    },
    job_publishing: (params, worker) => {
      const { phase, startedBy, publishedBy } = this.#reported(params, worker);
      if (phase === "settled") throw refuse(-32001);
      if (publishedBy === params.key) return {};
      if (publishedBy !== null) throw refuse(-32602, "the execution was published with another key");
      if (startedBy === null) throw refuse(-32004, "the execution has not started");
      const { store } = this.#options;
      if (store && !store.has(params.execution_id)) throw refuse(-32004, "the store has no checkpoint of the execution");
      return null;
    },
    job_finished: (params, worker) => {
      const { phase, finishedBy } = this.#reported(params, worker);
      if (finishedBy === params.key) return {};
      if (finishedBy !== null) throw refuse(-32602, "the execution was finished with another key");
      if (phase === "settled") throw refuse(-32001);
      const checked = checkResultValid(params.result);
      if (!checked.ok) throw new RefusalError(checked.refusal);
      const { reason } = params.result;
      const needed = reason === "cancelled" ? "cancelling" : "publishing";
      if (reason !== "failed" && phase !== needed) throw refuse(-32004, `${reason} needs ${needed}, not ${phase}`);
      return null;
    },
  };
  /** A connected worker works with these: it gets no lease, and keeps those that it was given. */
  readonly #handlers: WorkerHandlers = {
    worker_subscribe: [() => subscriptionId(Bun.randomUUIDv7())],
    worker_unsubscribe: [({ subscription }, socket) => this.#registrationOf(socket)?.subscription === subscription],
    lease_acquire: [() => ({ lease_ttl: LEASE_TTL_SECONDS, notify_interval: NOTIFY_INTERVAL_SECONDS, leases: [] })],
    lease_renew: [({ lease_ids }, socket) => ({ leases: lease_ids.map((id) => this.#renewed(this.#leaseOf(id, socket.data.worker))) })],
    job_started: [(params, socket) => startOf(this.#reported(params, socket.data.worker))],
    job_publishing: [() => ({})],
    job_finished: [() => ({})],
  };
  /** What an answer changes here, whether it came from a default or from the test. */
  readonly #effects: Effects = {
    worker_subscribe: (_params, subscription, frame) => {
      const { socket } = frame;
      const { worker, state } = socket.data;
      if (state !== "open") return;
      const previous = this.#registrations.get(worker)?.socket;
      this.#registrations.set(worker, { socket, subscription });
      frame.subscribed = subscription;
      if (previous && previous !== socket) {
        previous.data.state = "superseded";
        previous.close(4001, "superseded");
      }
    },
    worker_unsubscribe: (_params, isEnded, { socket }) => {
      if (isEnded && this.#registrationOf(socket)) this.#registrations.delete(socket.data.worker);
    },
    lease_acquire: (_params, { leases }, { socket }) => {
      for (const grant of leases) {
        this.#leases.set(grant.lease_id, {
          grant,
          worker: socket.data.worker,
          phase: grant.publishing ? "publishing" : "leased",
          startedBy: null,
          publishedBy: null,
          finishedBy: null,
        });
      }
    },
    lease_renew: (_params, { leases }) => {
      for (const { lease_id, status } of leases) {
        const lease = this.#leases.get(lease_id);
        if (lease && status === "cancelling") cancel(lease);
        if (lease && status === "stale") lease.phase = "settled";
      }
    },
    job_started: (params, { status }, { socket }) => {
      const lease = this.#reported(params, socket.data.worker);
      lease.startedBy = params.key;
      if (status === "cancelling") cancel(lease);
      if (lease.phase === "leased") lease.phase = "running";
    },
    job_publishing: (params, _result, { socket }) => {
      const lease = this.#reported(params, socket.data.worker);
      lease.publishedBy = params.key;
      lease.phase = "publishing";
    },
    job_finished: (params, _result, { socket }) => {
      const lease = this.#reported(params, socket.data.worker);
      lease.finishedBy = params.key;
      lease.phase = "settled";
    },
  };
  readonly #wire = createWireServer<WorkerMethod, InboundFrame>({
    worker_subscribe: (params, frame) => {
      this.#record({ method: "worker_subscribe", params }, frame);
      return this.#handle("worker_subscribe", params, frame);
    },
    worker_unsubscribe: (params, frame) => {
      this.#record({ method: "worker_unsubscribe", params }, frame);
      return this.#handle("worker_unsubscribe", params, frame);
    },
    lease_acquire: (params, frame) => {
      this.#record({ method: "lease_acquire", params }, frame);
      return this.#handle("lease_acquire", params, frame);
    },
    lease_renew: (params, frame) => {
      this.#record({ method: "lease_renew", params }, frame);
      return this.#handle("lease_renew", params, frame);
    },
    job_started: (params, frame) => {
      this.#record({ method: "job_started", params }, frame);
      return this.#handle("job_started", params, frame);
    },
    job_publishing: (params, frame) => {
      this.#record({ method: "job_publishing", params }, frame);
      return this.#handle("job_publishing", params, frame);
    },
    job_finished: (params, frame) => {
      this.#record({ method: "job_finished", params }, frame);
      return this.#handle("job_finished", params, frame);
    },
  });
  readonly #port: number;
  #server: Bun.Server<Connection> | null;
  #connections = 0;
  #failure: Error | null = null;

  constructor(options: FakeControlPlaneOptions) {
    this.#options = options;
    this.#accounts = [options.worker, ...(options.otherWorkers ?? [])];
    for (const { token } of this.#accounts) options.evidence.addSecret(token);
    this.#server = this.#listen(0);
    this.#port = Number(this.#server.port);
  }

  /** The value of NIRVANA_CONTROL_URL. */
  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  get calls(): readonly WorkerCall[] {
    return this.#calls.items;
  }

  /** Every frame that is not a valid request of a worker. Each has been answered with a refusal. */
  get invalidFrames(): readonly string[] {
    return this.#invalidFrames;
  }

  /** Decides about the next call of this method. What is added first is used first. */
  answerNext<M extends WorkerMethod>(method: M, answer: ProgrammedAnswer<M>): void {
    this.#queues[method].push(answer);
  }

  /** Replaces the default answer of this method. */
  answerAlways<M extends WorkerMethod>(method: M, handle: (params: Params<M>) => MaybePromise<Result<M>>): void {
    this.#handlers[method].push(handle);
  }

  /** The call may not have been answered yet. */
  waitForCall<M extends WorkerMethod>(method: M, options?: WaitOptions): Promise<CallOf<M>> {
    return this.#calls.waitFor((call): call is CallOf<M> => call.method === method, `call of ${method}`, options);
  }

  /** The worker has subscribed and has been answered, so that it can be notified. */
  waitForSubscription(options?: WaitOptions): Promise<SubscriptionId> {
    return this.#subscriptions.waitFor(() => true, "subscription", options);
  }

  notify(type: WorkerNotificationPayload["type"], worker: WorkerId = this.#options.worker.id): void {
    const { socket, subscription } = this.#registered(worker);
    this.#send(socket, notificationText({ subscription, result: { type } }));
  }

  /** The connection is lost, without a closing handshake. */
  dropSocket(worker: WorkerId = this.#options.worker.id): void {
    this.#registered(worker).socket.terminate();
  }

  /** Connections are refused until `goOnline`, and the present ones are lost. */
  async goOffline(): Promise<void> {
    for (const socket of this.#sockets) socket.terminate();
    await this.#server?.stop(true);
    this.#server = null;
  }

  /** Listens on the same port again. */
  goOnline(): void {
    this.#server ??= this.#listen(this.#port);
  }

  /** Rejects when a handler or an answer of the test itself was wrong. */
  async stop(): Promise<void> {
    await this.goOffline();
    if (this.#failure) throw this.#failure;
  }

  #listen(port: number): Bun.Server<Connection> {
    return Bun.serve<Connection>({
      hostname: "127.0.0.1",
      port,
      fetch: (request, server) => {
        if (new URL(request.url).pathname !== "/rpc") return new Response(null, { status: 404 });
        const account = this.#accounts.find(({ token }) => request.headers.get("authorization") === `Bearer ${token}`);
        if (!account) {
          const { text, httpStatus } = unauthorizedReply();
          return new Response(text, { status: httpStatus, headers: { "Content-Type": "application/json" } });
        }
        this.#connections += 1;
        const label = `fake-control-plane#${this.#connections}`;
        if (server.upgrade(request, { data: { worker: account.id, label, state: "open" } })) return undefined;
        return new Response(null, { status: 426 });
      },
      websocket: {
        open: (socket) => {
          this.#sockets.add(socket);
        },
        message: (socket, message) => this.#receive(socket, message),
        close: (socket) => {
          this.#sockets.delete(socket);
          // The late close of a superseded socket must not end the registration that replaced it.
          if (this.#registrationOf(socket)) this.#registrations.delete(socket.data.worker);
          socket.data.state = "closed";
        },
      },
    });
  }

  async #receive(socket: Socket, message: string | Buffer): Promise<void> {
    if (socket.data.state !== "open") return;
    const isText = typeof message === "string";
    const seen = isText ? message : `[binary frame of ${message.byteLength} bytes]`;
    this.#trace(socket, "received", seen);
    const frame: InboundFrame = { socket, call: null, delivery: "answer", subscribed: null };
    try {
      const { text } = await this.#wire.receive(isText ? message : "", frame);
      if (frame.call === null) this.#invalidFrames.push(seen);
      if (frame.delivery === "answer") {
        this.#send(socket, text);
        // Only now: a notification may not overtake the answer that names its subscription.
        if (frame.subscribed !== null) this.#subscriptions.append(frame.subscribed);
      }
      if (frame.delivery === "drop") socket.terminate();
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      socket.terminate();
    }
  }

  #record(call: MethodCall, frame: InboundFrame): void {
    const { socket } = frame;
    frame.call = call;
    const isRegistered = this.#registrationOf(socket) !== undefined;
    this.#calls.append({ ...call, worker: socket.data.worker, isRegistered });
  }

  async #handle<M extends WorkerMethod>(method: M, params: Params<M>, frame: InboundFrame): Promise<Result<M>> {
    const { socket } = frame;
    if (!this.#registrationOf(socket) && method !== "worker_subscribe" && method !== "worker_unsubscribe") throw refuse(-32003);
    const { worker } = socket.data;
    const check = this.#preconditions[method];
    // First of all: what the protocol refuses is refused, and uses up no answer of the test.
    check(params, worker);

    const answer: ProgrammedAnswer<M> = this.#queues[method].shift() ?? { kind: "default" };
    if (answer.kind === "drop_unhandled") {
      frame.delivery = "drop";
      throw refuse(-32603);
    }
    frame.delivery = answer.delivery ?? "answer";
    try {
      await answer.after;
    } catch (error) {
      this.#fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    if (answer.kind === "refusal") throw refuse(answer.code);
    try {
      // Other calls can have been handled while this one waited, so its preconditions are checked again after each wait.
      const repeated = check(params, worker);
      if (repeated !== null) return repeated;
      const result = await this.#programmed(method, params, answer, socket);
      const overtaken = check(params, worker);
      if (overtaken !== null) return overtaken;
      this.#effects[method](params, result, frame);
      return result;
    } catch (error) {
      // The worker gets a transient error, which it retries. The test has to see that its handler failed.
      if (!(error instanceof RefusalError)) this.#fail(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  }

  #programmed<M extends WorkerMethod>(
    method: M,
    params: Params<M>,
    answer: Exclude<ProgrammedAnswer<M>, { readonly kind: "drop_unhandled" | "refusal" }>,
    socket: Socket,
  ): MaybePromise<Result<M>> {
    if (answer.kind === "result") return answer.result;
    if (answer.kind === "handler") return answer.handle(params);
    const handle = this.#handlers[method].at(-1);
    if (!handle) throw new Error(`no handler for ${method}`);
    return handle(params, socket);
  }

  /** The lease of a report, which has to be the worker's own and that of the execution. */
  #reported({ lease_id, execution_id }: JobPublishingParams, worker: WorkerId): HeldLease {
    const lease = this.#leaseOf(lease_id, worker);
    if (lease.grant.execution_id !== execution_id) throw refuse(-32005);
    return lease;
  }

  #leaseOf(id: LeaseId, worker: WorkerId): HeldLease {
    const lease = this.#leases.get(id);
    if (lease?.worker !== worker) throw refuse(-32005);
    return lease;
  }

  #renewed({ grant, phase }: HeldLease): LeaseRenewEntry {
    const { lease_id: id } = grant;
    if (phase === "settled") return { lease_id: id, status: "stale" };
    const { store } = this.#options;
    const expiresAt = timestamp(new Date(Date.now() + LEASE_TTL_SECONDS * 1000).toISOString());
    const upload = store?.signedUrl(grant.execution_id, "PUT", expiresAt) ?? grant.checkpoint_upload;
    const status = phase === "cancelling" ? "cancelling" : "active";
    const entry = { lease_id: id, status, expires_at: expiresAt, checkpoint_upload: upload } as const;
    const source = grant.resume ?? grant.publishing;
    if (!source) return entry;
    const execution = "execution_id" in source ? source.execution_id : source.work_execution_id;
    return { ...entry, checkpoint_download: store?.signedUrl(execution, "GET", expiresAt) ?? source.checkpoint_download };
  }

  #registrationOf(socket: Socket): Registration | undefined {
    const registration = this.#registrations.get(socket.data.worker);
    return registration?.socket === socket ? registration : undefined;
  }

  #registered(worker: WorkerId): Registration {
    const registration = this.#registrations.get(worker);
    if (!registration) throw new Error(`worker ${worker} is not connected`);
    return registration;
  }

  #send(socket: Socket, text: string): void {
    if (socket.data.state !== "open") return;
    this.#trace(socket, "sent", text);
    socket.send(text);
  }

  #trace(socket: Socket, direction: "sent" | "received", frame: string): void {
    this.#options.evidence.trace({ direction, connection: socket.data.label, transport: "websocket", frame });
  }

  #fail(error: Error): void {
    this.#failure ??= error;
    this.#calls.fail(this.#failure);
  }
}
