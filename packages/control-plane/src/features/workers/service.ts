import { createHash } from "node:crypto";
import { refuse } from "@nirvana/wire";
import type {
  PageParams,
  SubscriptionId,
  WorkerAddParams,
  WorkerAddResult,
  WorkerId,
  WorkerListResult,
  WorkerSubscribeParams,
  WorkerUnsubscribeParams,
} from "@nirvana/wire";
import { pageOf } from "../../lib/pages.ts";
import type { WorkerConnection } from "../connections";
import { jobsHeldBy } from "../leases";
import type { ControlRecords, Operation } from "../state";

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

export function addWorker({ host }: WorkerAddParams, { records, identities }: Operation): WorkerAddResult {
  const id = identities.newWorkerId();
  const token = identities.newWorkerToken();
  records.saveWorker({ id, host, tokenHash: hashOf(token), version: null, tags: null, capacity: null });
  return { worker_id: id, host, token };
}

export const findWorkerByToken = (records: ControlRecords, token: string): WorkerId | null =>
  records.workerByTokenHash(hashOf(token))?.id ?? null;

export function subscribeWorker(
  { version, tags, capacity }: WorkerSubscribeParams,
  connection: WorkerConnection,
  { records, identities, connections, stage }: Operation,
): SubscriptionId {
  // It can have gone, or have a successor, since it sent this.
  if (connections.hasClosed(connection) || connections.isSuperseded(connection)) throw refuse(-32003);
  const worker = records.worker(connection.worker);
  if (worker) records.saveWorker({ ...worker, version, tags, capacity });
  const subscription = identities.newSubscriptionId();
  stage(connections.register(connection, subscription));
  return subscription;
}

/** False when this is not the active subscription of the socket. */
export function unsubscribeWorker(
  { subscription }: WorkerUnsubscribeParams,
  connection: WorkerConnection,
  { connections, stage }: Operation,
): boolean {
  if (connections.subscriptionOf(connection) !== subscription) return false;
  stage(connections.unregister(connection));
  return true;
}

export function listWorkers(params: PageParams<WorkerId>, { records, connections }: Operation): WorkerListResult {
  const { items, next } = pageOf(records.workers, ({ id }) => id, params);
  const jobs = jobsHeldBy(records, new Set(items.map(({ id }) => id)));
  return {
    items: items.map(({ id, host, version, tags, capacity }) => ({
      id,
      host,
      version,
      tags,
      capacity,
      active: connections.isActive(id),
      jobs: jobs.get(id) ?? [],
    })),
    next,
  };
}
