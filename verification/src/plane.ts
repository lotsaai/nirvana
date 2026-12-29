import { expect, onTestFinished } from "bun:test";
import { createControlPlane, type WorkerPeer, type WorkerSession } from "@nirvana/control-plane";
import {
  branchName,
  commitId,
  createWirePeer,
  executionId,
  gitRef,
  idempotencyKey,
  inspectRequest,
  leaseId,
  parseResponse,
  RefusalError,
  repositoryUrl,
} from "@nirvana/wire";
import type {
  AdminMethod,
  ErrorCode,
  ExecutionId,
  IdempotencyKey,
  JobCreateParams,
  JobId,
  LeaseId,
  LeaseAcquireParams,
  LeaseGrant,
  MethodName,
  Params,
  Result,
  SignedUrl,
  WireResponse,
  WorkerId,
  WorkerMethod,
  WorkerNotification,
  WorkerResultInputWire,
  WorkerTags,
  WorkspaceMeta,
} from "@nirvana/wire";
import { packCheckpoint } from "./checkpoint.ts";
import { Identities } from "./identities.ts";
import { Messages } from "./log.ts";
import { createState } from "./state.ts";
import { ObjectStorage } from "./storage.ts";
import { VirtualTime } from "./time.ts";

export const START = new Date("2026-03-04T05:06:07.000Z");
export const COMMIT = commitId("a".repeat(40));
export const OTHER_COMMIT = commitId("b".repeat(40));
export const REPO = repositoryUrl("https://forge.test/repo.git");
export const TAGS: WorkerTags = { os: "linux", arch: "x64", agents: ["claude"], type: "host" };
export const JOB = { title: "Title", prompt: "Prompt", repo: REPO, base_ref: gitRef("main") } satisfies JobCreateParams;
export const USAGE = { input_tokens: 1, output_tokens: 2 };
export const FAILED: WorkerResultInputWire = { reason: "failed", summary: "It failed", usage: USAGE };
export const CANCELLED: WorkerResultInputWire = { ...FAILED, reason: "cancelled" };
export const COMPLETED: WorkerResultInputWire = { reason: "completed", summary: "It is done", usage: USAGE };
export const ASKING: WorkerResultInputWire = {
  reason: "input_required",
  summary: "Which one?",
  usage: USAGE,
  question: { id: "question-1", text: "Which one?" },
};

/** The error that a promise rejects with. */
export async function rejection<T>(promise: Promise<T>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw error;
  }
  throw new Error("expected a rejection");
}

export async function refused<T>(call: Promise<T>, code: ErrorCode): Promise<void> {
  expect(await rejection(call)).toMatchObject({ refusal: { code } });
}

export function only<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined || items.length !== 1) throw new Error(`expected one item, not ${items.length}`);
  return item;
}

export const workspaceOf = (execution: ExecutionId): WorkspaceMeta => ({
  driver: "jj",
  path: `/work/${execution}`,
  branch: branchName(`work/${execution}`),
  repoPath: "/mirror",
  baseSha: COMMIT,
  baseRef: gitRef("main"),
});

/** What the clients of one plane make up. It differs from everything that the control plane makes. */
class ClientIds {
  #made = 0;

  unique(version: 4 | 7): string {
    this.#made += 1;
    return `0fffffff-ffff-${version}000-8000-${this.#made.toString(16).padStart(12, "0")}`;
  }

  newKey = (): IdempotencyKey => idempotencyKey(this.unique(4));
  newExecutionId = (): ExecutionId => executionId(this.unique(7));
  newLeaseId = (): LeaseId => leaseId(this.unique(7));
  idsOf = ({ execution_id, lease_id }: LeaseGrant, key = this.newKey()) => ({ key, execution_id, lease_id });
  startOf = (grant: LeaseGrant, key?: IdempotencyKey) => ({
    ...this.idsOf(grant, key),
    agent: "claude",
    agent_session_id: `session-${grant.execution_id}`,
    workspace: workspaceOf(grant.execution_id),
  });
}

type CheckpointOutcome = "completed" | "question";

/** Each session gives another checkpoint. */
export const checkpoint = (session: string, outcome: CheckpointOutcome = "completed"): Promise<Uint8Array> =>
  packCheckpoint({
    transcript: new Map([["session.jsonl", Buffer.from(`{"session":"${session}"}\n`)]]),
    base: COMMIT,
    result: {
      agent: "claude",
      agent_session_id: session,
      end:
        outcome === "completed"
          ? { kind: "completed", summary: "It is done", usage: USAGE }
          : { kind: "question", id: "question-1", text: "Which one?", usage: USAGE },
    },
    bundle: { kind: "empty" },
  });

/** Sends text as a client would, and checks what comes back against the contract. */
export class Client<M extends MethodName> {
  readonly #post: (text: string) => Promise<string>;
  readonly #transport: "http" | "websocket";
  #calls = 0;

  constructor(transport: "http" | "websocket", post: (text: string) => Promise<string>) {
    this.#transport = transport;
    this.#post = post;
  }

  async raw<K extends MethodName>(method: K, text: string): Promise<WireResponse<K>> {
    return parseResponse(method, await this.#post(text), inspectRequest(text), this.#transport);
  }

  async call<K extends M>(method: K, params: Params<K>): Promise<Result<K>> {
    this.#calls += 1;
    const response = await this.raw(method, JSON.stringify({ jsonrpc: "2.0", id: this.#calls, method, params }));
    if (response.kind === "refusal") throw new RefusalError(response.refusal);
    return response.result;
  }
}

/** One socket of a worker, as the control plane sees it. */
export class Socket extends Client<WorkerMethod> {
  readonly session: WorkerSession;
  readonly notifications: WorkerNotification[] = [];
  /** How the control plane has closed it, or null. */
  closed: { readonly code: number; readonly reason: string } | null = null;

  constructor(session: WorkerSession) {
    super("websocket", async (text) => {
      const reply = await session.receive(text);
      if (reply === null) throw new Error("dropped");
      return reply;
    });
    this.session = session;
  }

  /** The end of the socket on this side, however late the control plane learns of it. */
  close(): void {
    this.session.disconnect();
  }
}

/** A worker with one subscribed socket. */
export class TestWorker {
  readonly id: WorkerId;
  readonly token: string;
  readonly socket: Socket;
  readonly tags: WorkerTags;
  readonly #storage: ObjectStorage;
  readonly #ids: ClientIds;
  /** What claimAndPublish has uploaded for each execution. */
  readonly archives = new Map<ExecutionId, Uint8Array>();

  constructor(id: WorkerId, token: string, socket: Socket, tags: WorkerTags, storage: ObjectStorage, ids: ClientIds) {
    this.id = id;
    this.token = token;
    this.socket = socket;
    this.tags = tags;
    this.#storage = storage;
    this.#ids = ids;
  }

  async claim(claim: Partial<LeaseAcquireParams> = {}): Promise<readonly LeaseGrant[]> {
    const params = { tags: this.tags, capacity: 5, slots: 5, execution_ids: [], ...claim };
    return (await this.socket.call("lease_acquire", params)).leases;
  }

  async claimOne(claim?: Partial<LeaseAcquireParams>): Promise<LeaseGrant> {
    return only(await this.claim(claim));
  }

  start = (grant: LeaseGrant, key?: IdempotencyKey) => this.socket.call("job_started", this.#ids.startOf(grant, key));
  publish = (grant: LeaseGrant, key?: IdempotencyKey) => this.socket.call("job_publishing", this.#ids.idsOf(grant, key));
  finish = (grant: LeaseGrant, result: WorkerResultInputWire, key?: IdempotencyKey) =>
    this.socket.call("job_finished", { ...this.#ids.idsOf(grant, key), result });
  renew = async (grant: LeaseGrant) => only((await this.socket.call("lease_renew", { lease_ids: [grant.lease_id] })).leases);

  /** Claims the one available job, and does its work until it is publishing. */
  async claimAndPublish(outcome?: CheckpointOutcome): Promise<LeaseGrant> {
    const grant = await this.claimOne();
    await this.start(grant);
    const archive = await checkpoint(`session-${grant.execution_id}`, outcome);
    this.archives.set(grant.execution_id, archive);
    expect(this.#storage.put(grant.checkpoint_upload.url, archive)).toBe(200);
    await this.publish(grant);
    return grant;
  }
}

export interface PlaneOptions {
  readonly leaseTtlSeconds?: number;
  readonly checkpointUrlTtlSeconds?: number;
  readonly notifyIntervalSeconds?: number;
  readonly notifyLimit?: number;
}

const ADMIN_TOKEN = "admin-token";

/** A control plane of its own for one test, seen through its public calls. */
export async function startPlane(options: PlaneOptions = {}) {
  const { leaseTtlSeconds = 30, checkpointUrlTtlSeconds = 900, notifyIntervalSeconds = 5, notifyLimit = 1 } = options;
  const ids = new ClientIds();
  const { newKey, newExecutionId, newLeaseId, idsOf, startOf } = ids;
  const time = new VirtualTime(START);
  const state = createState();
  const storage = new ObjectStorage(time);
  const messages = new Messages();
  onTestFinished(async () => {
    await time.settle();
    state.assertCommitted();
    expect(messages.entries.filter(({ level }) => level === "error")).toEqual([]);
    expect(time.scheduled).toBe(0);
  });
  const control = createControlPlane(
    {
      adminToken: ADMIN_TOKEN,
      leases: {
        leaseTtl: leaseTtlSeconds,
        checkpointUrlTtl: checkpointUrlTtlSeconds,
        announcements: { limit: notifyLimit, interval: notifyIntervalSeconds },
      },
    },
    { state, checkpoints: storage, identities: new Identities("worker-token"), time, log: messages.log },
  );
  const adminWith = (token: string) => new Client<AdminMethod>("http", async (text) => (await control.admin(token, text)).text);
  const admin = adminWith(ADMIN_TOKEN);

  /** Null when the token is refused. */
  async function open(token: string): Promise<Socket | null> {
    const opened: { socket: Socket | null } = { socket: null };
    // It checks each notification against the contract. It sends nothing.
    const reader = createWirePeer({
      send: () => {},
      onNotification: (notification) => void opened.socket?.notifications.push(notification),
    });
    const peer: WorkerPeer = {
      origin: "https://control.test",
      send: (message) => void reader.receive(message),
      close: (code, reason) => {
        if (opened.socket) opened.socket.closed ??= { code, reason };
      },
    };
    const session = await control.connect(token, peer);
    opened.socket = session && new Socket(session);
    return opened.socket;
  }
  const connect = async (token: string): Promise<Socket> => {
    const socket = await open(token);
    if (!socket) throw new Error("the token was refused");
    return socket;
  };
  const addWorker = async () => {
    const { worker_id: id, token } = await admin.call("worker_add", { host: "host" });
    return { id, token };
  };
  /** One more socket for the worker of this account, or a new worker. */
  const join = async (tags: WorkerTags = TAGS, account?: Pick<TestWorker, "id" | "token">) => {
    const { id, token } = account ?? (await addWorker());
    const socket = await connect(token);
    await socket.call("worker_subscribe", { version: "1", capacity: 5, tags });
    return new TestWorker(id, token, socket, tags, storage, ids);
  };
  const create = async (params: JobCreateParams = JOB): Promise<JobId> => (await admin.call("job_create", params)).job_id;
  const jobOf = async (job_id: JobId) => (await admin.call("job_get", { job_id })).job;
  const executionsOf = async (job_id: JobId) => (await admin.call("job_get", { job_id })).executions;
  const summaryOf = async (worker: Pick<TestWorker, "id">) => {
    const { items } = await admin.call("worker_list", {});
    return only(items.filter(({ id }) => id === worker.id));
  };
  /** Lets time pass until this instant, in milliseconds since the epoch. What is due by then has happened. */
  const reach = (instant: number) => time.advance(Math.max(instant - time.now().getTime(), 0));
  return {
    control,
    state,
    storage,
    time,
    messages,
    admin,
    adminWith,
    open,
    connect,
    addWorker,
    join,
    create,
    jobOf,
    executionsOf,
    summaryOf,
    newKey,
    newExecutionId,
    newLeaseId,
    idsOf,
    startOf,
    reach,
    now: () => time.now().getTime(),
    /** Until the first instant at which this has expired. */
    expiry: ({ expires_at }: Pick<LeaseGrant, "expires_at">) => reach(Date.parse(expires_at)),
    upload: async ({ url }: SignedUrl, body?: Uint8Array) => storage.put(url, body ?? (await checkpoint(ids.unique(4)))),
    /** The checkpoint is there, and is this one to the last byte. */
    expectCheckpoint(signed: SignedUrl | undefined, archive: Uint8Array | undefined): void {
      if (!signed || !archive) throw new Error("expected a URL and a checkpoint");
      const stored = storage.get(signed.url);
      expect(typeof stored === "number" ? stored : Buffer.from(archive).equals(stored)).toBe(true);
    },
  };
}
