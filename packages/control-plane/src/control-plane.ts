import { createHash, timingSafeEqual } from "node:crypto";
import { isOversized, oversizedReply, RefusalError, unauthorizedReply } from "@nirvana/wire";
import type { SubscriptionId, WireReply, WorkerId } from "@nirvana/wire";
import type { CheckpointAccess } from "./features/checkpoints";
import { createConnections, type StagedChange, type WorkerPeer } from "./features/connections";
import type { LeaseSettings } from "./features/leases";
import { type ControlIdentities, type ControlState, isThenable, type Operation } from "./features/state";
import { findWorkerByToken } from "./features/workers";
import type { Log } from "./lib/log.ts";
import type { Time } from "./lib/time.ts";
import { createAdminRpc, createWorkerRpc, type Decide } from "./rpc.ts";

export interface ControlSettings {
  readonly adminToken: string;
  readonly leases: LeaseSettings;
}

/** Everything outside of the control plane that it uses. */
export interface ControlEffects {
  readonly state: ControlState;
  readonly checkpoints: CheckpointAccess;
  readonly identities: ControlIdentities;
  readonly time: Time;
  readonly log: Log;
}

/** Identity carried by an authenticated open socket. No bearer token is retained. */
export interface WorkerAttachment {
  readonly worker: WorkerId;
  readonly subscription: SubscriptionId | null;
}

/** One socket of a worker, whose token was accepted. */
export interface WorkerSession {
  readonly attachment: WorkerAttachment;
  /** The answer to a request, or null when the socket was superseded. Rejects when there is no answer that may be sent. */
  receive(request: string): Promise<string | null>;
  disconnect(): void;
}

export interface ControlPlane {
  isAdmin(token: string): boolean;
  admin(token: string, request: string): Promise<WireReply>;
  /** Null when no worker has the token. */
  connect(token: string, peer: WorkerPeer): Promise<WorkerSession | null>;
  /** Restore an already authenticated socket without repeating worker_subscribe. */
  restore(attachment: WorkerAttachment, peer: WorkerPeer): WorkerSession;
}

const sha256 = (text: string): Buffer => createHash("sha256").update(text).digest();

/** The control plane, without the server that it is reached through. Nothing happens before the first call. */
export function createControlPlane({ adminToken, leases }: ControlSettings, effects: ControlEffects): ControlPlane {
  const { state, checkpoints, identities, time, log } = effects;
  const onFailure = (error: Error): void => log("warning", "A handler failed:", error);
  const adminHash = sha256(adminToken);
  const connections = createConnections(time);

  const decide: Decide = async (decision) => {
    const staged: StagedChange[] = [];
    const actions: (() => void)[] = [];
    const settled = await state
      .transaction((records) => {
        const operation: Operation = {
          records,
          now: time.now(),
          settings: leases,
          identities,
          checkpoints,
          connections,
          stage: (change) => void staged.push(change),
          afterCommit: (action) => void actions.push(action),
        };
        try {
          const value = decision(operation);
          if (isThenable(value)) throw new Error("a decision cannot wait for anything");
          return { kind: "decided", value } as const;
        } catch (error) {
          if (error instanceof RefusalError) return { kind: "refused", error } as const;
          throw error;
        }
      })
      .catch((error: Error) => {
        for (const change of staged.toReversed()) change.undo();
        throw error;
      });
    for (const change of staged) change.commit();
    for (const action of actions) action();
    if (settled.kind === "refused") throw settled.error;
    return settled.value;
  };

  const adminRpc = createAdminRpc(decide, onFailure);
  const workerRpc = createWorkerRpc(decide, onFailure, (execution) => checkpoints.exists(execution));
  const isAdmin = (token: string): boolean => timingSafeEqual(sha256(token), adminHash);

  function restore({ worker, subscription }: WorkerAttachment, peer: WorkerPeer): WorkerSession {
    const connection = { worker, peer };
    if (subscription !== null) connections.register(connection, subscription).commit();
    return {
      get attachment() {
        return { worker, subscription: connections.subscriptionOf(connection) };
      },
      async receive(request) {
        if (connections.isSuperseded(connection)) return null;
        const { text } = isOversized(request) ? oversizedReply(request) : await workerRpc.receive(request, connection);
        return connections.isSuperseded(connection) ? null : text;
      },
      disconnect: () => connections.disconnect(connection),
    };
  }

  return {
    isAdmin,
    restore,
    async admin(token, request) {
      if (!isAdmin(token)) return unauthorizedReply();
      return isOversized(request) ? oversizedReply(request) : adminRpc.receive(request, null);
    },
    async connect(token, peer) {
      const worker = await state.transaction((records) => findWorkerByToken(records, token));
      return worker === null ? null : restore({ worker, subscription: null }, peer);
    },
  };
}
