import type { Model, ExecutionId } from "@nirvana/nirvanad/model";
import type { WorkspacedConfig } from "../../lib/config.ts";
import {
  deleteReport,
  executionsWithProcess,
  executionsWithReports,
  findExecution,
  insertGrant,
  listExecutions,
  listHeld,
  loseLease,
  pendingReports,
  saveReport,
  settleLease,
  type Execution,
  type PendingReport,
  type Report,
  type ReportKind,
  type WorkerDb,
} from "../record";
import { createApi, request, type Answer } from "./calls.ts";
import { downloadCheckpoint, uploadCheckpoint, type Holder } from "./checkpoint.ts";
import { createConnection, type ConnectionTiming } from "./connection.ts";

// Everything the worker says to the control plane (docs/design/v0.md, 5.4 to 5.8): it claims, renews its leases and
// sends its reports. What a job execution does with the answers is the business of the hooks.

export type LinkHooks = {
  /** A new job execution is in the record. */
  onGrant: (execution: Execution) => void;
  /** The lease is confirmed. `cancelling` when a cancel was requested. */
  onConfirmed: (executionId: ExecutionId, cancelling: boolean) => void;
  /** The lease is lost, or the control plane refused a report that only a defective worker sends. */
  onLost: (executionId: ExecutionId) => void;
};

/** How a report was answered. `lost`: the worker no longer has the job. */
export type Delivery = "ok" | "cancelling" | "lost";

export type LinkOptions = {
  config: WorkspacedConfig;
  db: WorkerDb;
  hooks: LinkHooks;
  log: (message: string) => void;
  timing?: Partial<ConnectionTiming>;
};

const CLAIM_EVERY_MS = 5 * 60 * 1000;

export function createLink({ config, db, hooks, log, timing }: LinkOptions) {
  const api = createApi(config.url, config.token);
  // Until a claim has been answered: the defaults of the control plane.
  // A restarted worker may have no free slot to claim with, but its leases say how long they live.
  let leaseTtl = listHeld(db)[0]?.leaseTtl ?? 30;
  let notifyInterval = 5;
  let claiming = false;
  let claimAgain = false;
  let stopped = false;
  const delivering = new Set<ExecutionId>();
  /** When each lease expires by the clock of this worker, which only ends the retries of a renewal. */
  const expiry = new Map<ExecutionId, number>();
  const waiting = new Map<string, ((d: Delivery) => void)[]>();
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let renewal: ReturnType<typeof setInterval> | undefined;

  const after = (ms: number, fn: () => void) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
  };

  const connection = createConnection({
    url: config.url,
    token: config.token,
    stated: { version: config.version, tags: config.tags, capacity: config.capacity },
    confirm: async () => {
      // Expired leases too: the control plane makes them active again if nobody has claimed the job.
      const answers = await Promise.all(listHeld(db).map((e) => renew(e)));
      return answers.every(Boolean);
    },
    onConnected: () => {
      // The claim counts the slots that the reports free.
      void Promise.all(executionsWithReports(db).map(deliver)).then(claim);
    },
    onNotification: (n) => {
      if (n === "cancel") for (const e of listHeld(db)) void renew(e);
      // The delay lets one claim cover every job queued in the interval.
      else after(notifyInterval * 1000, () => void claim());
    },
    maxBackoffMs: () => 2 * leaseTtl * 1000,
    log,
    ...(timing ? { timing } : {}),
  });

  /** An answer that says the worker is disconnected. */
  function isDown<T>(a: Answer<T>, what: string): boolean {
    if (a.kind !== "unanswered" && !(a.kind === "refused" && a.refusal === "not_connected")) return false;
    const status = a.kind === "unanswered" && a.status !== undefined ? ` was answered ${a.status}` : " was not answered";
    connection.disconnect(`${what}${status}`);
    return true;
  }

  function lose(executionId: ExecutionId): void {
    expiry.delete(executionId);
    loseLease(db, executionId);
    hooks.onLost(executionId);
  }

  // ---- leases

  /** False when the call was not answered. */
  async function renew(e: Execution): Promise<boolean> {
    const asked = Date.now();
    const known = expiry.get(e.id) ?? 0;
    // An expired lease is asked for once more: the control plane may still have it.
    const until = known > asked ? known : asked + leaseTtl * 1000;
    const a = await request((signal) => api.leases({ lease_id: e.leaseId }).patch(undefined, { fetch: { signal } }), config.retry, {
      until,
    });
    if (isDown(a, "lease_renew")) return false;
    if (a.kind === "ok") {
      expiry.set(e.id, asked + leaseTtl * 1000);
      hooks.onConfirmed(e.id, a.data.cancelling);
    } else if (a.kind === "refused") {
      log(`job execution ${e.id}: lease_renew was refused ${a.refusal}`);
      lose(e.id);
    }
    return true;
  }

  /** Renew every third of the lifetime, which leaves room for a retry before a lease expires. */
  function scheduleRenewal(): void {
    clearInterval(renewal);
    renewal = setInterval(
      () => {
        if (connection.connected) for (const e of listHeld(db)) void renew(e);
      },
      (leaseTtl * 1000) / 3,
    );
  }

  // ---- claims

  /** Slots are taken until the job is settled or lost and no process of the job execution is left. */
  function freeSlots(): number {
    const running = executionsWithProcess(db);
    const taken = listExecutions(db)
      .filter((e) => e.lease === "held" || running.has(e.id))
      .reduce((sum, e) => sum + e.grant.job.weight, 0);
    return config.capacity - taken;
  }

  /** At most one claim is unanswered. Whatever asks for another in that time leads to one further claim. */
  async function claim(): Promise<void> {
    if (claiming) {
      claimAgain = true;
      return;
    }
    const slots = freeSlots();
    if (stopped || !connection.connected || slots < 1) return;
    claiming = true;
    claimAgain = false;
    try {
      const execution_ids = listExecutions(db).map((e) => e.id);
      const body = { tags: config.tags, capacity: config.capacity, slots, execution_ids };
      const asked = Date.now();
      // A retry selects from the jobs of its own time. Leases whose answer was lost expire.
      const a = await request((signal) => api.leases.post(body, { fetch: { signal } }), config.retry, {
        wanted: () => connection.connected,
      });
      if (isDown(a, "lease_acquire")) return;
      if (a.kind === "refused") log(`lease_acquire was refused ${a.refusal}: ${a.detail ?? ""}`);
      if (a.kind !== "ok") return;
      if (a.data.lease_ttl !== leaseTtl) {
        leaseTtl = a.data.lease_ttl;
        scheduleRenewal();
      }
      notifyInterval = a.data.notify_interval;
      for (const grant of a.data.leases) {
        const execution = insertGrant(db, grant, leaseTtl);
        if (!execution) continue;
        expiry.set(execution.id, asked + leaseTtl * 1000);
        hooks.onGrant(execution);
      }
    } finally {
      claiming = false;
    }
    if (claimAgain) void claim();
  }

  // ---- reports

  function send(report: PendingReport): Promise<Answer<Model["accepted"]>> {
    const route = api.executions({ execution_id: report.executionId });
    const headers = { "lease-id": report.leaseId };
    return request(
      (signal) => {
        const options = { headers, fetch: { signal } };
        switch (report.kind) {
          case "job_started":
            return route["agent-session"].put(report.body, options);
          case "job_publishing":
            return route.publishing.put(report.body, options);
          case "branch_pushed":
            return route["branch-pushed"].put(report.body, options);
          case "job_published":
            return route.published.put(report.body, options);
          case "job_finished":
            return route.result.put(report.body, options);
        }
      },
      config.retry,
      { wanted: () => connection.connected },
    );
  }

  function settle(r: { executionId: ExecutionId; kind: ReportKind }, d: Delivery): void {
    deleteReport(db, r.executionId, r.kind);
    const key = `${r.executionId}/${r.kind}`;
    const resolvers = waiting.get(key) ?? [];
    waiting.delete(key);
    for (const resolve of resolvers) resolve(d);
  }

  /** Send the reports of one job execution in report order, each after the preceding one has been answered. */
  async function deliver(executionId: ExecutionId): Promise<void> {
    if (delivering.has(executionId)) return;
    delivering.add(executionId);
    try {
      while (!stopped && connection.connected) {
        const next = pendingReports(db, executionId)[0];
        if (!next) return;
        const a = await send(next);
        if (isDown(a, next.kind)) return;
        if (a.kind === "ok") {
          if (next.kind === "job_finished") {
            settleLease(db, executionId);
            expiry.delete(executionId);
          }
          if (a.data.cancelling) hooks.onConfirmed(executionId, true);
          settle(next, a.data.cancelling ? "cancelling" : "ok");
        } else if (a.kind === "refused" && a.refusal === "lease_expired") {
          const e = findExecution(db, executionId);
          if (!e || !(await renew(e))) return;
        } else if (a.kind === "refused") {
          log(`job execution ${executionId}: ${next.kind} was refused ${a.refusal}: ${a.detail ?? ""}`);
          lose(executionId);
          settle(next, "lost");
        }
      }
    } finally {
      delivering.delete(executionId);
    }
  }

  /** Resolves when the worker is connected and holds a confirmed lease; false when the lease is lost. */
  async function confirmed(executionId: ExecutionId): Promise<boolean> {
    for (;;) {
      if (stopped) return new Promise<never>(() => {}); // the daemon ends: nothing is decided any more
      if (findExecution(db, executionId)?.lease !== "held") return false;
      const e = findExecution(db, executionId);
      if (!e) return false;
      if (connection.connected && (await renew(e)) && findExecution(db, executionId)?.lease !== "lost") return true;
      await Bun.sleep(200);
    }
  }

  /** Repeats a checkpoint call until it is answered. Null when the lease is lost. */
  async function transferred<T>(executionId: ExecutionId, call: (holder: Holder) => Promise<Answer<T>>): Promise<T | null> {
    while (await confirmed(executionId)) {
      const e = findExecution(db, executionId);
      if (!e) return null;
      const a = await call({ url: config.url, token: config.token, retry: config.retry, leaseId: e.leaseId });
      if (a.kind === "ok") return a.data;
      if (isDown(a, "the checkpoint call") || a.kind === "unanswered") continue;
      if (a.refusal === "lease_expired") continue;
      log(`job execution ${executionId}: the checkpoint call was refused ${a.refusal}: ${a.detail ?? ""}`);
      lose(executionId);
      return null;
    }
    return null;
  }

  return {
    confirmed,
    /** False when the lease is lost. */
    uploadCheckpoint: async (executionId: ExecutionId, archive: Uint8Array): Promise<boolean> =>
      (await transferred(executionId, (holder) => uploadCheckpoint(holder, executionId, archive))) !== null,
    /** The checkpoint of the job execution `of`, which the claim has named. Null when the lease is lost. */
    downloadCheckpoint: (executionId: ExecutionId, of: ExecutionId): Promise<Uint8Array | "missing" | null> =>
      transferred(executionId, (holder) => downloadCheckpoint(holder, of)),
    get connected(): boolean {
      return connection.connected;
    },
    /** Keep the report until it is answered. Repeating it after a restart is safe. */
    report(e: Pick<Execution, "id" | "leaseId">, r: Report): Promise<Delivery> {
      saveReport(db, e, r);
      const answered = new Promise<Delivery>((resolve) => {
        const key = `${e.id}/${r.kind}`;
        waiting.set(key, [...(waiting.get(key) ?? []), resolve]);
      });
      void deliver(e.id);
      return answered;
    },
    /** A slot may have become free. */
    claim: () => void claim(),
    start(): void {
      connection.start();
      scheduleRenewal();
      const periodic = () => {
        void claim();
        after(CLAIM_EVERY_MS, periodic);
      };
      after(CLAIM_EVERY_MS, periodic);
    },
    stop(): void {
      stopped = true;
      clearInterval(renewal);
      for (const timer of timers) clearTimeout(timer);
      connection.stop();
    },
  };
}

export type Link = ReturnType<typeof createLink>;
