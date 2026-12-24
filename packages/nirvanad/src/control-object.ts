import { DurableObject } from "cloudflare:workers";
import type {
  DurableObjectState,
  ReadableStream as CloudflareStream,
  Request as CloudflareRequest,
  FixedLengthStream as FixedLengthStreamType,
  WebSocket as CloudflareSocket,
  WebSocketPair as WebSocketPairType,
  WebSocketRequestResponsePair as AutoResponseType,
} from "@cloudflare/workers-types";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import { v7 } from "uuid";
import migrations from "../drizzle/migrations.js";
import {
  type AdminError,
  PING,
  PONG,
  refuse,
  type Held,
  type Model,
  type Notification,
  type Result,
  type CommentId,
  type ExecutionId,
  type Id,
  type JobId,
  type LeaseId,
  type WorkerId,
} from "./features/contract";
import { executionsOf, type StoredCheckpoint } from "./features/checkpoints";
import { acquire } from "./features/dispatch";
import * as executions from "./features/executions";
import * as jobs from "./features/jobs";
import * as questions from "./features/questions";
import { schema, type Db, type Op, type Settings } from "./features/storage";
import * as workers from "./features/workers";
import type { Env } from "./lib/env.ts";

declare const WebSocketPair: typeof WebSocketPairType;
declare const WebSocketRequestResponsePair: typeof AutoResponseType;
declare const FixedLengthStream: typeof FixedLengthStreamType;

type Accepted = Model["accepted"];
type Refused = Model["refused"];

const OPEN = 1;
const SUPERSEDED = 4409;

/**
 * The one Durable Object: every table of section 5.2, the workers' sockets, and the maker of every id. The Cloudflare
 * Worker calls its methods with content it has validated. It sets no alarm and keeps no state in memory. Each
 * operation is one synchronous transaction.
 */
export class ControlObject extends DurableObject {
  private readonly db: Db;
  private readonly settings: Settings;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = drizzle(ctx.storage, { schema, casing: "snake_case" });
    this.settings = {
      leaseTtl: Number(env.LEASE_TTL),
      notifyLimit: Number(env.NOTIFY_LIMIT),
      notifyInterval: Number(env.NOTIFY_INTERVAL),
    };
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
    void ctx.blockConcurrencyWhile(async () => migrate(this.db, migrations));
  }

  private operate<T>(fn: (op: Op) => T): T {
    const { kv } = this.ctx.storage;
    return this.db.transaction((tx) => {
      const now = Date.now();
      const newId = <T extends Id>(): T => {
        // A later millisecond for every id: each is greater than all before it, also when the clock runs backwards.
        const msecs = Math.max(now, (kv.get<number>("last_id_time") ?? 0) + 1);
        kv.put("last_id_time", msecs);
        return v7({ msecs }) as T; // made here, so there is nothing to validate
      };
      return fn({ tx, now, newId, settings: this.settings });
    });
  }

  // ---- worker calls

  workerOf(tokenDigest: string): WorkerId | null {
    return this.db.select({ id: schema.workers.id }).from(schema.workers).where(eq(schema.workers.token, tokenDigest)).get()?.id ?? null;
  }

  /** The connection check, then the operation. */
  private call<T extends object>(workerId: WorkerId, fn: (op: Op) => T | Refused): T | Refused {
    return this.openSockets(workerId).length === 0 ? refuse("not_connected") : this.operate(fn);
  }

  leaseAcquire(workerId: WorkerId, r: Model["leaseAcquire"]): Model["acquired"] | Refused {
    let another = false;
    const res = this.call(workerId, (op) => {
      const granted = acquire(op, workerId, r);
      if ("refusal" in granted) return granted;
      // A job without a publication to complete came from the queue.
      another = granted.leases.some((l) => l.publishing === undefined) && jobs.anyQueued(op);
      return granted;
    });
    if (another) this.announce();
    return res;
  }

  leaseRenew(workerId: WorkerId, leaseId: LeaseId): Model["renewed"] | Refused {
    return this.call(workerId, (op) => executions.renew(op, workerId, leaseId));
  }

  jobStarted(workerId: WorkerId, held: Held, r: Model["jobStarted"]): Accepted | Refused {
    return this.call(workerId, (op) => executions.started(op, workerId, held, r));
  }

  jobPublishing(workerId: WorkerId, held: Held): Accepted | Refused {
    return this.call(workerId, (op) => executions.publishing(op, workerId, held));
  }

  /**
   * The job execution that did the work, if R2 has its checkpoint. R2 cannot be read inside an operation. A checkpoint is
   * never deleted, so the operation only has to check that this is still the job execution that it depends on.
   */
  private async storedOrigin({ execution_id }: Held): Promise<ExecutionId | null> {
    const origin = this.operate((op) => executions.originOf(op, execution_id));
    return origin !== null && (await this.env.TRANSCRIPTS.head(origin)) !== null ? origin : null;
  }

  async branchPushed(workerId: WorkerId, held: Held, r: Model["branchPushed"]): Promise<Accepted | Refused> {
    const stored = await this.storedOrigin(held);
    return this.call(workerId, (op) => executions.pushed(op, workerId, held, r, stored));
  }

  jobPublished(workerId: WorkerId, held: Held, r: Model["jobPublished"]): Accepted | Refused {
    return this.call(workerId, (op) => executions.published(op, workerId, held, r));
  }

  async jobFinished(workerId: WorkerId, held: Held, result: Result): Promise<Accepted | Refused> {
    const needsCheckpoint = result.reason === "completed" || result.reason === "input_required";
    const stored = needsCheckpoint ? await this.storedOrigin(held) : null;
    return this.call(workerId, (op) => executions.finished(op, workerId, held, result, stored));
  }

  async checkpointUpload(workerId: WorkerId, held: Held, body: CloudflareStream, length: number): Promise<Accepted | Refused> {
    const check = () => this.call(workerId, (op) => executions.checkpointUpload(op, workerId, held));
    const allowed = check();
    if ("refusal" in allowed) return allowed;
    // R2 needs to know the length of a stream.
    const fixed = new FixedLengthStream(length);
    await Promise.all([body.pipeTo(fixed.writable), this.env.TRANSCRIPTS.put(held.execution_id, fixed.readable)]);
    return check();
  }

  /** checkpoint_read */
  async transcriptRead(workerId: WorkerId, held: Held): Promise<StoredCheckpoint | Refused> {
    const allowed = this.call(workerId, (op) => executions.checkpointRead(op, workerId, held));
    return "refusal" in allowed ? allowed : this.stored([held.execution_id]);
  }

  // ---- admin calls

  private created<T extends { created: boolean }>(r: T | AdminError): T | AdminError {
    if ("created" in r && r.created) this.announce();
    return r;
  }

  createJob(r: Model["createJob"]) {
    return this.created(this.operate((op) => jobs.createJob(op, r)));
  }

  reply(jobId: JobId, r: Model["replyCall"]) {
    return this.created(this.operate((op) => jobs.reply(op, jobId, r)));
  }

  resumeAgain(replyId: CommentId, key: string | undefined) {
    return this.created(this.operate((op) => jobs.resumeAgain(op, replyId, key)));
  }

  getJob(id: JobId) {
    return this.operate((op) => jobs.getJob(op, id));
  }

  listJobs(r: Model["jobQuery"]) {
    return this.operate((op) => jobs.listJobs(op, r));
  }

  deleteJob(id: JobId) {
    const [r, another] = this.operate((op) => [jobs.deleteJob(op, id), jobs.anyQueued(op)] as const);
    if ("deleted" in r && another) this.announce();
    return r;
  }

  cancelJob(id: JobId) {
    const [r, another] = this.operate((op) => [jobs.cancelJob(op, id), jobs.anyQueued(op)] as const);
    if (!("status" in r)) return r;
    if (r.holder !== undefined) this.notify(this.openSockets(r.holder), "cancel");
    else if (r.changed && another) this.announce();
    return { status: r.status };
  }

  openQuestions() {
    return this.operate((op) => questions.openQuestions(op));
  }

  listComments(jobId: JobId) {
    return this.operate((op) => questions.listComments(op, jobId));
  }

  addWorker(host: string, tokenHash: string) {
    return this.operate((op) => workers.addWorker(op, host, tokenHash));
  }

  listWorkers() {
    return this.operate((op) => workers.listWorkers(op, (id) => this.openSockets(id).length > 0));
  }

  checkpointOfJob(id: JobId) {
    return this.stored(this.operate((op) => executionsOf(op, id)));
  }

  checkpointOfExecution(id: ExecutionId) {
    return this.stored([id]);
  }

  /** The checkpoint of the first of these job executions that has one. */
  private async stored(executionIds: ExecutionId[]): Promise<StoredCheckpoint> {
    for (const id of executionIds) {
      const object = await this.env.TRANSCRIPTS.get(id);
      if (object) return { body: object.body };
    }
    return { body: null };
  }

  // ---- sockets

  private openSockets(workerId?: WorkerId): CloudflareSocket[] {
    return this.ctx.getWebSockets(workerId).filter((ws) => ws.readyState === OPEN);
  }

  /** Opening the socket registers the worker and closes its older one. */
  fetch(request: CloudflareRequest): Response {
    const { workerId, stated } = workers.readHandover(request);
    const older = this.ctx.getWebSockets(workerId);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [workerId]);
    server.serializeAttachment({ worker_id: workerId });
    for (const ws of older) ws.close(SUPERSEDED, "superseded");
    this.db.update(schema.workers).set(stated).where(eq(schema.workers.id, workerId)).run();
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  }

  /** A worker sends nothing but pings, which Cloudflare answers. */
  webSocketMessage(): void {}

  webSocketClose(ws: { close(): void }): void {
    ws.close();
  }

  private notify(sockets: CloudflareSocket[], notification: Notification): void {
    for (const ws of sockets) {
      try {
        ws.send(notification);
      } catch {
        // Best effort: the socket is closing, and the worker's periodic claim covers the loss.
      }
    }
  }

  /** At most N `job_available` within M seconds. What exceeds the limit is not announced and leaves no record. */
  private announce(): void {
    const { kv } = this.ctx.storage;
    const { notifyLimit, notifyInterval } = this.settings;
    const sockets = this.openSockets();
    if (sockets.length === 0) return;
    const now = Date.now();
    const recent = (kv.get<number[]>("announced") ?? []).filter((t) => t > now - notifyInterval * 1000);
    if (recent.length >= notifyLimit) return;
    kv.put("announced", [...recent, now]);
    this.notify(sockets, "job_available");
  }
}
