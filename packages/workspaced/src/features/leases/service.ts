import { RefusalError, WireViolation } from "@nirvana/wire";
import type { LeaseAcquireResult, LeaseGrant, LeaseId, LeaseRenewEntry, Params, Result, SignedUrl, WorkerMethod } from "@nirvana/wire";
import { MAX_DELAY, TimedOut, unlessAborted, within } from "../../lib/timing.ts";
import { Interrupted, openSocket, type WorkerSocket } from "./socket.ts";
import type { LeaseSettings, ReportMethod } from "./types.ts";

const ATTEMPTS = 3;
/** In seconds, until the first claim has been answered. */
const DEFAULT_LEASE_TTL = 30;
const DEFAULT_NOTIFY_INTERVAL = 5;

/** The execution is over for this worker: it stops the agent, publishes and reports nothing, and removes the workspace. */
export class LeaseLost extends Error {
  override readonly name = "LeaseLost";
}

/** Whether the same call can succeed when it is made again. */
const isTransient = (error: Error): boolean => error instanceof TimedOut || codeOf(error) === -32603;

const codeOf = (error: Error): number | null => (error instanceof RefusalError ? error.refusal.code : null);

/** Sending the same again would give the same: only a defective worker, or control plane, gets here. */
const isFinal = (error: Error): boolean => {
  const code = codeOf(error);
  return error instanceof WireViolation || (code !== null && code !== -32603 && code !== -32003);
};

/** Something to be done soon. Several requests before it is taken up are one. */
class PendingRequest {
  #next = Promise.withResolvers<null>();

  make(): void {
    this.#next.resolve(null);
  }

  /** Waits for a request, and takes it up. False when the socket has closed, which leaves the request to its successor. */
  async taken(socket: WorkerSocket): Promise<boolean> {
    await this.#next.promise;
    if (!socket.isOpen()) return false;
    this.#next = Promise.withResolvers<null>();
    return true;
  }
}

const DISCONNECTED = AbortSignal.abort(new Interrupted("not connected"));

/** A lease that the worker was granted, until it releases it. */
export class HeldLease {
  readonly grant: LeaseGrant;
  /** In seconds. */
  readonly ttl: number;
  readonly #connection: Connection;
  readonly #lost = new AbortController();
  readonly #cancelled = new AbortController();
  #upload: SignedUrl;
  #download: SignedUrl | null;
  /** Not that of the control plane, whose clock can be another one. A lease from a record has yet to be confirmed. */
  #expiresAt = 0;
  #expired = new AbortController();
  #expiryTimer: Timer | undefined;

  constructor(connection: Connection, grant: LeaseGrant, ttl: number) {
    this.#connection = connection;
    this.grant = grant;
    this.ttl = ttl;
    this.#upload = grant.checkpoint_upload;
    this.#download = (grant.resume ?? grant.publishing)?.checkpoint_download ?? null;
    this.#expired.abort(new Interrupted("the lease is not confirmed"));
  }

  /** Aborted when the job is no longer this worker's. */
  get lost(): AbortSignal {
    return this.#lost.signal;
  }

  /** Aborted when the control plane has said that the job is being cancelled. */
  get cancelled(): AbortSignal {
    return this.#cancelled.signal;
  }

  /** Where the checkpoint of this execution goes. */
  get upload(): string {
    return this.#upload.url;
  }

  /** The checkpoint from which this execution goes on. */
  get download(): string {
    if (!this.#download) throw new Error("the lease has no checkpoint to download");
    return this.#download.url;
  }

  apply(entry: LeaseRenewEntry, askedAt: number): void {
    if (entry.status === "stale") return this.lose("it is stale");
    this.confirm(askedAt);
    this.#upload = entry.checkpoint_upload;
    this.#download = entry.checkpoint_download ?? this.#download;
    if (entry.status === "cancelling") this.cancel();
  }

  cancel(): void {
    this.#cancelled.abort();
  }

  lose(reason: string): void {
    if (this.lost.aborted) return;
    console.log(`The lease of ${this.grant.execution_id} is lost: ${reason}`);
    clearTimeout(this.#expiryTimer);
    this.#lost.abort();
  }

  /** Aborted when the worker is no longer connected. The next connection has a signal of its own. */
  get disconnected(): AbortSignal {
    return this.#connection.disconnected;
  }

  /** Aborted when the lease may have run out, and until it is confirmed again. It then has another signal. */
  get expired(): AbortSignal {
    return this.#expired.signal;
  }

  /** Until when no other worker can have the job, in milliseconds since the epoch, by the clock of this worker. */
  get expiresAt(): number {
    return this.#expiresAt;
  }

  /** Whether the lease cannot have expired yet. */
  isCurrent(): boolean {
    return Date.now() < this.#expiresAt;
  }

  /** The control plane has answered a request for the lease, and extended it at the earliest when it was asked. */
  confirm(askedAt: number): void {
    const expiresAt = askedAt + this.ttl * 1000;
    // Answers can overtake each other, or come when the time that they give is over.
    if (this.lost.aborted || expiresAt <= Math.max(this.#expiresAt, Date.now())) return;
    this.#expiresAt = expiresAt;
    if (this.expired.aborted) this.#expired = new AbortController();
    this.#awaitExpiry();
  }

  #awaitExpiry(): void {
    clearTimeout(this.#expiryTimer);
    const expire = () => (this.isCurrent() ? this.#awaitExpiry() : this.#expired.abort(new Interrupted("the lease may have run out")));
    this.#expiryTimer = setTimeout(expire, Math.min(this.#expiresAt - Date.now(), MAX_DELAY));
  }

  /** Waits until the worker is connected and knows that it has the lease, which may take a renewal. Rejects with LeaseLost. */
  confirmed(): Promise<void> {
    return this.#connection.confirmed(this);
  }

  /** Renews the lease now, which gives new URLs. */
  renew(): Promise<void> {
    return this.#connection.renew(this);
  }

  /** Sends a report until it is answered, over as many connections as that takes. Rejects with LeaseLost. */
  report<M extends ReportMethod>(method: M, params: Params<M>): Promise<Result<M>> {
    return this.#connection.report(this, method, params);
  }

  /** Frees its slots. No process of the execution may be left. */
  release(): void {
    clearTimeout(this.#expiryTimer);
    this.#connection.release(this);
  }
}

/** The one connection of the worker, with the leases that depend on it (docs/design/v0.md, 5.8). */
export class Connection {
  readonly #settings: LeaseSettings;
  readonly #onGrant: (lease: HeldLease) => void;
  readonly #held = new Map<LeaseId, HeldLease>();
  readonly #reports = new Set<Promise<object>>();
  readonly #renewals = new PendingRequest();
  readonly #claims = new PendingRequest();
  /** Who waits for a renewal that starts later than they asked. */
  readonly #awaitingRenewal: (() => void)[] = [];
  /** Set while the worker is connected: subscribed, and with every lease confirmed. */
  #live: WorkerSocket | null = null;
  #connected = Promise.withResolvers<null>();
  #leaseTtl = DEFAULT_LEASE_TTL;
  #notifyInterval = DEFAULT_NOTIFY_INTERVAL;
  #renewTimer: Timer | undefined;
  #announcedTimer: Timer | undefined;
  #isStopped = false;

  constructor(settings: LeaseSettings, onGrant: (lease: HeldLease) => void) {
    this.#settings = settings;
    this.#onGrant = onGrant;
  }

  /** Takes up a lease, a new one or that of a record. */
  hold(grant: LeaseGrant, ttl: number): HeldLease {
    const lease = new HeldLease(this, grant, ttl);
    this.#held.set(grant.lease_id, lease);
    this.#leaseTtl = ttl;
    return lease;
  }

  release({ grant }: HeldLease): void {
    this.#held.delete(grant.lease_id);
    this.#claims.make();
  }

  /** Connects, and connects again whenever the socket is lost: at once, and then with a growing delay. */
  async run(): Promise<void> {
    const { retry, claimInterval } = this.#settings;
    setInterval(() => this.#claims.make(), Math.min(claimInterval, MAX_DELAY));
    for (let failures = 0; !this.#isStopped; failures += 1) {
      if (failures > 0) await Bun.sleep(Math.min(retry.delay * 2 ** (failures - 1), 2 * this.#leaseTtl * 1000, MAX_DELAY));
      try {
        const socket = await openSocket(this.#settings, ({ result }) => this.#notified(result.type));
        const lasted = await this.#serve(socket);
        // Two daemons with one token close each other's socket. That must not become a race.
        if (lasted >= retry.delay) failures = -1;
      } catch (error) {
        console.warn("Not connected:", error instanceof Error ? error.message : error);
      }
    }
  }

  /** Nothing is claimed, reported or published from now on. */
  stop(): void {
    this.#isStopped = true;
    this.#live?.close("the worker stops");
  }

  /** Aborted when the present connection is lost, and while there is none. */
  get disconnected(): AbortSignal {
    return this.#live?.ended ?? DISCONNECTED;
  }

  async confirmed(lease: HeldLease): Promise<void> {
    const { lost } = lease;
    while (!lost.aborted) {
      if (!this.#live?.isOpen()) {
        await unlessAborted(this.#connected.promise, lost);
        continue;
      }
      if (lease.isCurrent()) return;
      await this.renew(lease);
    }
    throw new LeaseLost();
  }

  async renew({ lost }: HeldLease): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<null>();
    this.#awaitingRenewal.push(() => resolve(null));
    this.#renewals.make();
    await unlessAborted(promise, lost);
    if (lost.aborted) throw new LeaseLost();
  }

  async report<M extends ReportMethod>(lease: HeldLease, method: M, params: Params<M>): Promise<Result<M>> {
    const delivery = this.#deliver(lease, method, params);
    this.#reports.add(delivery);
    try {
      return await delivery;
    } finally {
      this.#reports.delete(delivery);
    }
  }

  async #deliver<M extends ReportMethod>(lease: HeldLease, method: M, params: Params<M>): Promise<Result<M>> {
    const { timeout, delay } = this.#settings.retry;
    let attempt = 1;
    let previous: WorkerSocket | null = null;
    for (;;) {
      // Before every attempt: another worker can have got the job while this one waited.
      await this.confirmed(lease);
      const socket = this.#live;
      if (!socket) continue;
      if (socket !== previous) attempt = 1;
      previous = socket;
      const askedAt = Date.now();
      try {
        const answer = within(socket.peer.call(method, params), timeout, `answer to ${method}`);
        const result = await unlessAborted(answer, lease.lost);
        if (result === null) continue;
        lease.confirm(askedAt);
        return result;
      } catch (error) {
        const problem = error instanceof Error ? error : new Error(String(error));
        if (codeOf(problem) === -32002) {
          await this.renew(lease);
        } else if (isFinal(problem)) {
          lease.lose(`${method} was refused: ${problem.message}`);
        } else if (isTransient(problem) && attempt < ATTEMPTS) {
          await unlessAborted(Bun.sleep(delay * 2 ** (attempt - 1)), AbortSignal.any([lease.lost, socket.ended]));
          attempt += 1;
        } else {
          socket.close(`${method} was not answered: ${problem.message}`);
        }
      }
    }
  }

  /** Returns how long the worker was connected, in milliseconds. */
  async #serve(socket: WorkerSocket): Promise<number> {
    const { version, capacity, tags } = this.#settings;
    let connectedAt = Date.now();
    try {
      await this.#call(socket, "worker_subscribe", { version, capacity, tags });
      // Nothing else is sent before the leases are confirmed, the expired ones included.
      await this.#renewAll(socket);
      // The worker can have been told to stop in the meantime.
      if (this.#isStopped) return 0;
      connectedAt = Date.now();
      this.#live = socket;
      this.#connected.resolve(null);
      await Promise.race([socket.closed, this.#keepRenewing(socket), this.#keepClaiming(socket)]);
    } catch (error) {
      if (!this.#live) throw error;
      console.warn("Disconnected:", error instanceof Error ? error.message : error);
    } finally {
      socket.close("a call was not answered");
      if (this.#live) this.#connected = Promise.withResolvers<null>();
      this.#live = null;
    }
    return Date.now() - connectedAt;
  }

  /**
   * The last error of a call that has used up its attempts. The socket is then to be closed. `mayRetry` is asked whether
   * another attempt after this delay, in milliseconds, is still of use.
   */
  async #call<M extends WorkerMethod>(
    socket: WorkerSocket,
    method: M,
    params: Params<M>,
    mayRetry: (delay: number) => boolean = () => true,
  ): Promise<Result<M>> {
    const { timeout, delay } = this.#settings.retry;
    for (let attempt = 1; ; attempt += 1) {
      const pause = delay * 2 ** (attempt - 1);
      try {
        return await within(socket.peer.call(method, params), timeout, `answer to ${method}`);
      } catch (error) {
        if (!(error instanceof Error && isTransient(error)) || attempt === ATTEMPTS || !mayRetry(pause)) throw error;
      }
      await Bun.sleep(pause);
    }
  }

  #notified(type: "job_available" | "cancel"): void {
    if (type === "cancel") return this.#renewals.make();
    if (this.#announcedTimer) return;
    // One claim after the interval covers every job that was queued in it.
    const delay = Math.min(this.#notifyInterval * 1000, MAX_DELAY);
    this.#announcedTimer = setTimeout(() => {
      this.#announcedTimer = undefined;
      this.#claims.make();
    }, delay);
  }

  async #keepRenewing(socket: WorkerSocket): Promise<void> {
    while (await this.#renewals.taken(socket)) await this.#renewAll(socket);
  }

  /** One call for every lease. */
  async #renewAll(socket: WorkerSocket): Promise<void> {
    const waiting = this.#awaitingRenewal.splice(0);
    const leases = [...this.#held.values()].filter(({ lost }) => !lost.aborted);
    const askedAt = Date.now();
    const isAnyLeft = () => leases.some(({ lost }) => !lost.aborted);
    const current = leases.filter((lease) => lease.isCurrent());
    // No retry waits past the end of a lease that has not run out. One that has can be renewed as long as an answer is of use.
    const mayRetry = (delay: number) => {
      const ends = current.filter(({ lost }) => !lost.aborted).map(({ expiresAt }) => expiresAt);
      const deadline = ends.length > 0 ? Math.min(...ends) : askedAt + this.#leaseTtl * 1000;
      return isAnyLeft() && Date.now() + delay < deadline;
    };
    try {
      if (leases.length > 0) {
        const lease_ids = leases.map(({ grant }) => grant.lease_id);
        const { leases: entries } = await this.#call(socket, "lease_renew", { lease_ids }, mayRetry);
        for (const entry of entries) this.#held.get(entry.lease_id)?.apply(entry, askedAt);
      }
    } catch (error) {
      // Leases that were all lost in the meantime are no reason to disconnect.
      if (isAnyLeft()) {
        if (!(error instanceof Error && isFinal(error))) {
          this.#awaitingRenewal.unshift(...waiting);
          throw error;
        }
        for (const lease of leases) lease.lose(`lease_renew was refused: ${error.message}`);
      }
    }
    for (const resolve of waiting) resolve();
    clearTimeout(this.#renewTimer);
    this.#renewTimer = undefined;
    if (this.#held.size > 0) this.#scheduleRenewal();
  }

  /** A renewal that is due already stays so: a claim renews nothing, however often the worker claims. */
  #scheduleRenewal(): void {
    this.#renewTimer ??= setTimeout(
      () => {
        this.#renewTimer = undefined;
        this.#renewals.make();
      },
      Math.min((this.#leaseTtl * 1000) / 3, MAX_DELAY),
    );
  }

  /** There is never more than one claim without an answer. */
  async #keepClaiming(socket: WorkerSocket): Promise<void> {
    // What was reported while the worker was disconnected comes first.
    await Promise.allSettled(this.#reports);
    this.#claims.make();
    while (await this.#claims.taken(socket)) await this.#claim(socket);
  }

  async #claim(socket: WorkerSocket): Promise<void> {
    const { tags, capacity } = this.#settings;
    const grants = [...this.#held.values()].map(({ grant }) => grant);
    const slots = capacity - grants.reduce((used, { job }) => used + job.weight, 0);
    if (slots < 1) return;
    try {
      const execution_ids = grants.map(({ execution_id }) => execution_id);
      const askedAt = Date.now();
      this.#accept(await this.#call(socket, "lease_acquire", { tags, capacity, slots, execution_ids }), askedAt);
    } catch (error) {
      if (!(error instanceof Error && isFinal(error))) throw error;
      console.error("The claim was refused:", error.message);
    }
  }

  #accept({ lease_ttl, notify_interval, leases }: LeaseAcquireResult, askedAt: number): void {
    this.#leaseTtl = lease_ttl;
    this.#notifyInterval = notify_interval;
    for (const grant of leases) {
      const lease = this.hold(grant, lease_ttl);
      lease.confirm(askedAt);
      this.#onGrant(lease);
    }
    if (leases.length > 0) this.#scheduleRenewal();
  }
}
