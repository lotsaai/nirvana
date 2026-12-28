import { createHash, randomBytes } from "node:crypto";
import { workerId } from "@nirvana/wire";
import type {
  PageParams,
  SubscriptionId,
  WorkerAddParams,
  WorkerAddResult,
  WorkerId,
  WorkerListResult,
  WorkerSubscribeParams,
} from "@nirvana/wire";
import { pageOf } from "../../lib/pages.ts";
import { isActive, register, type WorkerConnection } from "../connections";
import { jobsHeldBy } from "../leases";
import type { Worker } from "./types.ts";

const workers = new Map<WorkerId, Worker>();
/** By the hash of its token. The token itself is not kept. */
const idsByToken = new Map<string, WorkerId>();

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

export function addWorker({ host }: WorkerAddParams): WorkerAddResult {
  const id = workerId(Bun.randomUUIDv7());
  const token = randomBytes(32).toString("base64url");
  workers.set(id, { id, host, version: null, tags: null, capacity: null });
  idsByToken.set(hashOf(token), id);
  return { worker_id: id, host, token };
}

export const findWorkerByToken = (token: string): WorkerId | undefined => idsByToken.get(hashOf(token));

export function subscribeWorker({ version, tags, capacity }: WorkerSubscribeParams, connection: WorkerConnection): SubscriptionId {
  const worker = workers.get(connection.worker);
  if (worker) workers.set(worker.id, { ...worker, version, tags, capacity });
  return register(connection);
}

export function listWorkers(params: PageParams<WorkerId>): WorkerListResult {
  const { items, next } = pageOf(workers.values(), ({ id }) => id, params);
  return { items: items.map((worker) => ({ ...worker, active: isActive(worker.id), jobs: jobsHeldBy(worker.id) })), next };
}
