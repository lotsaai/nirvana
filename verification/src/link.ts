import type { ControlPlane } from "@nirvana/control-plane";
import { refuse } from "@nirvana/wire";
import type {
  LeaseAcquireResult,
  LeaseGrant,
  LeaseId,
  LeaseRenewResult,
  Params,
  RequestId,
  WorkerMethod,
  WorkerNotification,
} from "@nirvana/wire";
import type { ControlConnection, ControlLink } from "@nirvana/worker";
import { Stream, type VirtualTime } from "./time.ts";

/** What happens to one call, and to its answer. */
export type CallFault =
  /** The control plane sees the call when `until` settles. */
  | { readonly kind: "hold_call"; readonly until: Promise<null> }
  /** The control plane handles the call, and its answer gets lost. */
  | { readonly kind: "lose_response" }
  /** The control plane handles the call. Its answer arrives when `until` settles. */
  | { readonly kind: "hold_response"; readonly until: Promise<null> }
  /** The control plane handles the call, and the connection is lost before its answer, with every later one if so said. */
  | { readonly kind: "drop_connection"; readonly goes_offline?: boolean }
  /** The control plane does not see the call, which is answered with a transient error. */
  | { readonly kind: "transient_error" }
  /** The control plane does not see the call, which is answered with this text. */
  | { readonly kind: "answer"; readonly text: (id: RequestId) => string };

type MethodCall = { [M in WorkerMethod]: { readonly method: M; readonly params: Params<M> } }[WorkerMethod];
export type ObservedCall = MethodCall & {
  /** Counts the connections, from 1. */
  readonly connection: number;
  /** The code of the refusal, or null for a result. Undefined until the control plane has answered. */
  refusal?: number | null;
  /** The leases that the answer to a `lease_renew` says are lost. */
  stale?: readonly LeaseId[];
  leases?: readonly LeaseGrant[];
};
type CallOf<M extends WorkerMethod> = Extract<ObservedCall, { readonly method: M }>;

interface Answer {
  readonly error?: { readonly code: number };
  readonly result?: LeaseAcquireResult | LeaseRenewResult;
}

/** The network between one worker and the control plane. It passes text on, observes it, and breaks what a network can break. */
export class Network {
  readonly #control: ControlPlane;
  readonly #time: VirtualTime;
  readonly calls: ObservedCall[] = [];
  readonly notifications: {
    readonly type: WorkerNotification["result"]["type"];
    readonly connection: number;
    readonly callsBefore: number;
  }[] = [];
  /** Every refusal of the control plane. Injected ones are not in here. */
  readonly refusals: { readonly code: number; readonly connection: number }[] = [];
  readonly #faults: { readonly method: WorkerMethod; readonly fault: CallFault }[] = [];
  readonly #open = new Set<() => void>();
  /** How often a connection was asked for, also while there was none. */
  attempts = 0;
  #connections = 0;
  #isOffline = false;

  constructor(control: ControlPlane, time: VirtualTime) {
    this.#control = control;
    this.#time = time;
  }

  callsOf<M extends WorkerMethod>(method: M): CallOf<M>[] {
    return this.calls.filter((call): call is CallOf<M> => call.method === method);
  }

  /** Hits the next call of this method that no earlier fault hits. */
  failNext(method: WorkerMethod, fault: CallFault): void {
    this.#faults.push({ method, fault });
  }

  /** The present connections are lost, on both sides. New ones are accepted. */
  dropConnections(): void {
    for (const drop of Array.from(this.#open)) drop();
  }

  goOffline(): void {
    this.#isOffline = true;
    this.dropConnections();
  }

  goOnline(): void {
    this.#isOffline = false;
  }

  readonly link: ControlLink = { connect: (token) => this.#connect(token) };

  async #connect(token: string): Promise<ControlConnection> {
    this.attempts += 1;
    if (this.#isOffline) throw new Error("the network is down");
    const incoming = new Stream<string>();
    let isOpen = true;
    const number = this.#connections + 1;
    const close = (error: Error): void => {
      if (!isOpen) return;
      isOpen = false;
      this.#open.delete(drop);
      incoming.fail(error);
    };
    const drop = (): void => {
      if (!isOpen) return;
      close(new Error("the connection was lost"));
      session?.disconnect();
    };
    const session = await this.#control.connect(token, {
      origin: "https://control.test",
      send: (text) => {
        const { params }: { readonly params: WorkerNotification } = JSON.parse(text);
        if (isOpen) this.notifications.push({ type: params.result.type, connection: number, callsBefore: this.calls.length });
        if (isOpen) incoming.push(text);
      },
      close: (code, reason) => close(new Error(`${code} ${reason}`)),
    });
    if (!session) throw new Error("the token was refused");
    this.#connections = number;
    if (isOpen) this.#open.add(drop);

    const pass = async (text: string): Promise<void> => {
      const { id, ...request }: MethodCall & { readonly id: RequestId } = JSON.parse(text);
      const call: ObservedCall = { ...request, connection: number };
      if (!this.#time.allows(call.method)) return;
      const index = this.#faults.findIndex(({ method }) => method === call.method);
      const fault = index === -1 ? null : (this.#faults.splice(index, 1)[0]?.fault ?? null);
      this.calls.push(call);
      const answer = (reply: string): void => {
        if (isOpen) incoming.push(reply);
      };
      if (fault?.kind === "transient_error")
        return answer(JSON.stringify({ jsonrpc: "2.0", id, error: refuse(-32603, "injected").refusal }));
      if (fault?.kind === "answer") return answer(fault.text(id));
      if (fault?.kind === "hold_call") await fault.until;
      if (!isOpen) return;
      const reply = await session.receive(text);
      if (reply === null) return;
      const { error, result }: Answer = JSON.parse(reply);
      call.refusal = error?.code ?? null;
      if (call.method === "lease_acquire" && result && "lease_ttl" in result) call.leases = result.leases;
      if (error) this.refusals.push({ code: error.code, connection: number });
      if (call.method === "lease_renew" && result && !("lease_ttl" in result))
        call.stale = result.leases.flatMap(({ lease_id, status }) => (status === "stale" ? [lease_id] : []));
      if (fault?.kind === "lose_response") return;
      if (fault?.kind === "drop_connection") return fault.goes_offline ? this.goOffline() : drop();
      if (fault?.kind === "hold_response") await fault.until;
      answer(reply);
    };
    return {
      incoming,
      send: (text) =>
        void pass(text).catch((error: Error) => {
          close(error);
          session.disconnect();
        }),
      close: drop,
    };
  }
}
