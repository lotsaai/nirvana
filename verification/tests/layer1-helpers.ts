import { expect } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { branchName, gitRef, idempotencyKey } from "@nirvana/wire";
import type {
  ErrorCode,
  ExecutionId,
  IdempotencyKey,
  JobCreateParams,
  JobId,
  LeaseAcquireParams,
  LeaseGrant,
  SignedUrl,
  WorkerId,
  WorkerResultInputWire,
  WorkerTags,
  WorkspaceMeta,
} from "@nirvana/wire";
import { HttpClient, type NirvanadOptions, packCheckpoint, SocketClient, startNirvanad, VerificationRun } from "../src/index.ts";
import { COMMIT, REPO, rejection, TAGS, type useCleanup } from "./helpers.ts";

export const ADMIN_TOKEN = "layer1-admin-token";
/** The executable under test: every test starts this one. */
export const nirvanadBin = (): string => process.env.NIRVANAD_BIN ?? join(import.meta.dir, "../../packages/nirvanad/bin/nirvanad");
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

export const newKey = (): IdempotencyKey => idempotencyKey(crypto.randomUUID());

export async function refused<T>(call: Promise<T>, code: ErrorCode): Promise<void> {
  expect(await rejection(call)).toMatchObject({ refusal: { code } });
}

export function only<T>(items: readonly T[]): T {
  const [item] = items;
  if (item === undefined || items.length !== 1) throw new Error(`expected one item, not ${items.length}`);
  return item;
}

export const idsOf = ({ execution_id, lease_id }: LeaseGrant, key = newKey()) => ({ key, execution_id, lease_id });

export const workspaceOf = (execution: ExecutionId): WorkspaceMeta => ({
  driver: "jj",
  path: `/work/${execution}`,
  branch: branchName(`work/${execution}`),
  repoPath: "/mirror",
  baseSha: COMMIT,
  baseRef: gitRef("main"),
});

export const startOf = (grant: LeaseGrant, key = newKey()) => ({
  ...idsOf(grant, key),
  agent: "claude",
  agent_session_id: `session-${grant.execution_id}`,
  workspace: workspaceOf(grant.execution_id),
});

type CheckpointOutcome = "completed" | "question";

/** Each session gives another checkpoint. */
export const checkpoint = (outcome: CheckpointOutcome = "completed", session: string = crypto.randomUUID()): Promise<Uint8Array> =>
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

export const upload = async ({ url }: SignedUrl, body?: Uint8Array): Promise<number> => {
  const headers = { "Content-Type": "application/zstd" };
  return (await fetch(url, { method: "PUT", headers, body: Buffer.from(body ?? (await checkpoint())) })).status;
};

/** The checkpoint is there, and is this one to the last byte. */
export async function expectCheckpoint(signed: SignedUrl | undefined, archive: Uint8Array | undefined): Promise<void> {
  if (!signed || !archive) throw new Error("expected a URL and a checkpoint");
  const response = await fetch(signed.url);
  expect(response.status).toBe(200);
  expect(Buffer.from(archive).equals(await response.bytes())).toBe(true);
}

/** Until the lease of the grant has expired by the clock of the control plane, which is the same one here. */
export const expiry = ({ expires_at }: Pick<LeaseGrant, "expires_at">): Promise<void> =>
  Bun.sleep(Math.max(Date.parse(expires_at) - Date.now(), 0) + 10);

/** A worker with one subscribed socket. */
export class TestWorker {
  readonly id: WorkerId;
  readonly token: string;
  readonly socket: SocketClient;
  readonly tags: WorkerTags;
  /** What claimAndPublish has uploaded for each execution. */
  readonly archives = new Map<ExecutionId, Uint8Array>();

  constructor(id: WorkerId, token: string, socket: SocketClient, tags: WorkerTags) {
    this.id = id;
    this.token = token;
    this.socket = socket;
    this.tags = tags;
  }

  async claim(claim: Partial<LeaseAcquireParams> = {}): Promise<readonly LeaseGrant[]> {
    const params = { tags: this.tags, capacity: 5, slots: 5, execution_ids: [], ...claim };
    return (await this.socket.call("lease_acquire", params)).leases;
  }

  async claimOne(claim?: Partial<LeaseAcquireParams>): Promise<LeaseGrant> {
    return only(await this.claim(claim));
  }

  start = (grant: LeaseGrant, key?: IdempotencyKey) => this.socket.call("job_started", startOf(grant, key));
  publish = (grant: LeaseGrant, key?: IdempotencyKey) => this.socket.call("job_publishing", idsOf(grant, key));
  finish = (grant: LeaseGrant, result: WorkerResultInputWire, key?: IdempotencyKey) =>
    this.socket.call("job_finished", { ...idsOf(grant, key), result });
  renew = async (grant: LeaseGrant) => only((await this.socket.call("lease_renew", { lease_ids: [grant.lease_id] })).leases);

  /** Claims the one available job, and does its work until it is publishing. */
  async claimAndPublish(outcome?: CheckpointOutcome): Promise<LeaseGrant> {
    const grant = await this.claimOne();
    await this.start(grant);
    const archive = await checkpoint(outcome, `session-${grant.execution_id}`);
    this.archives.set(grant.execution_id, archive);
    expect(await upload(grant.checkpoint_upload, archive)).toBe(200);
    await this.publish(grant);
    return grant;
  }
}

/** A control plane of its own for one test, seen only through its endpoints. */
export async function startPlane(defer: ReturnType<typeof useCleanup>, options: Omit<NirvanadOptions, "adminToken"> = {}) {
  process.env.NIRVANAD_BIN = nirvanadBin();
  const { RUN_ID } = process.env;
  const run = new VerificationRun(`${RUN_ID ?? "layer1"}-${Bun.randomUUIDv7()}`);
  const { evidence } = run;
  if (RUN_ID === undefined) defer(() => rm(evidence.dir, { recursive: true, force: true }));
  defer(() => run.cleanup());
  const { url } = await startNirvanad(run, { adminToken: ADMIN_TOKEN, ...options });

  const http = (token: string | null) => new HttpClient({ url, token, evidence, label: "http" });
  const admin = http(ADMIN_TOKEN);
  const connect = async (token: string | null) => {
    const socket = await SocketClient.open({ url, token, evidence, label: "socket" });
    defer(() => socket.close());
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
    return new TestWorker(id, token, socket, tags);
  };
  const create = async (params: JobCreateParams = JOB): Promise<JobId> => (await admin.call("job_create", params)).job_id;
  const jobOf = async (job_id: JobId) => (await admin.call("job_get", { job_id })).job;
  const executionsOf = async (job_id: JobId) => (await admin.call("job_get", { job_id })).executions;
  const summaryOf = async (worker: Pick<TestWorker, "id">) => {
    const { items } = await admin.call("worker_list", {});
    return only(items.filter(({ id }) => id === worker.id));
  };
  return { url, http, admin, connect, addWorker, join, create, jobOf, executionsOf, summaryOf };
}
