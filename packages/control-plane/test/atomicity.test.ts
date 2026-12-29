// What no request can show: whether a refused or failed call has changed anything. Every request that would show it
// applies the expiry of leases first.
import { expect, test } from "bun:test";
import { createWireClient, gitRef, idempotencyKey, inspectRequest, parseResponse, repositoryUrl } from "@nirvana/wire";
import type { AdminMethod, ErrorCode, JobId, LeaseGrant, Params, WorkerMethod } from "@nirvana/wire";
import { createControlPlane, createMemoryCheckpoints, createMemoryState, type LeaseSettings, type WorkerSession } from "../src/index.ts";
import { Clock, identities } from "./helpers.ts";

const SETTINGS: LeaseSettings = { leaseTtl: 1, checkpointUrlTtl: 900, announcements: { limit: 1, interval: 5 } };
const TAGS = { os: "linux", arch: "x64", agents: ["claude"], type: "host" } as const;
const CLAIM = { tags: TAGS, capacity: 5, slots: 5, execution_ids: [] };
const FAILED = { reason: "failed", summary: "", usage: { input_tokens: 0, output_tokens: 0 } } as const;
const ADMIN = "admin";
interface Connection {
  readonly token: string;
  readonly session: WorkerSession;
  readonly peer: { origin: string };
}

async function send<M extends WorkerMethod>({ session }: Connection, method: M, text: string) {
  const reply = await session.receive(text);
  if (reply === null) throw new Error("expected a reply");
  return parseResponse(method, reply, inspectRequest(text), "websocket");
}
const call = <M extends WorkerMethod>(connection: Connection, method: M, params: Params<M>) =>
  send(connection, method, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
const codeOf = async (response: ReturnType<typeof send>) => {
  const answer = await response;
  return answer.kind === "refusal" ? answer.refusal.code : null;
};

function start() {
  const time = new Clock();
  const state = createMemoryState();
  const control = createControlPlane(
    { adminToken: ADMIN, leases: SETTINGS },
    { state, checkpoints: createMemoryCheckpoints({ secret: new Uint8Array(32), time }), identities, time, log: () => {} },
  );
  const admin = createWireClient<AdminMethod>(async (text) => (await control.admin(ADMIN, text)).text);
  async function connect(token: string): Promise<Connection> {
    const peer = { origin: "http://127.0.0.1", send: () => {}, close: () => {} };
    const session = await control.connect(token, peer);
    if (!session) throw new Error("expected a session");
    return { token, session, peer };
  }
  async function register(): Promise<Connection> {
    const connection = await connect((await admin.call("worker_add", { host: "host" })).token);
    await call(connection, "worker_subscribe", { version: "1", capacity: 5, tags: TAGS });
    return connection;
  }
  const newJob = async () =>
    (await admin.call("job_create", { title: "", prompt: "p", repo: repositoryUrl("https://forge.test/r"), base_ref: gitRef("main") }))
      .job_id;
  /** As they are stored, which applies no expiry. */
  const statusOf = (job: JobId) => state.transaction((records) => records.job(job)?.job.status);
  const attemptsOf = (job: JobId) => state.transaction((records) => records.attemptsOf(job));
  return { admin, time, register, connect, newJob, statusOf, attemptsOf };
}
async function claim(connection: Connection): Promise<readonly LeaseGrant[]> {
  const answer = await call(connection, "lease_acquire", CLAIM);
  if (answer.kind === "refusal") throw new Error(answer.refusal.message);
  return answer.result.leases;
}

test("a call that Checks 1 to 3 refuse does not expire a lease that is due", async () => {
  const { admin, time, register, connect, newJob, statusOf } = start();
  const [worker, stranger] = [await register(), await register()];
  const job = await newJob();
  const [grant] = await claim(worker);
  if (!grant) throw new Error("expected a lease");
  await admin.call("job_cancel", { job_id: job });
  time.pass(1);

  const { lease_id, execution_id } = grant;
  const finish = { key: idempotencyKey("00000000-0000-4000-8000-000000000001"), lease_id, execution_id, result: FAILED };
  const unregistered = await connect(worker.token);
  // Not registered, and not the owner either.
  const neither = await connect(stranger.token);
  const refusals: [string, () => ReturnType<typeof send>, ErrorCode][] = [
    ["not JSON", () => send(worker, "job_finished", "{"), -32700],
    ["wrong principal", () => send(worker, "job_finished", '{"jsonrpc":"2.0","id":1,"method":"job_list","params":{}}'), -32000],
    ["Check 1", () => send(worker, "job_finished", '{"jsonrpc":"2.0","id":1,"method":"job_finished","params":{}}'), -32602],
    ["Check 1, slots", () => call(worker, "lease_acquire", { ...CLAIM, slots: 6 }), -32602],
    ["Check 2, finish", () => call(unregistered, "job_finished", finish), -32003],
    ["Check 2, renewal", () => call(unregistered, "lease_renew", { lease_ids: [lease_id] }), -32003],
    ["Check 2, claim", () => call(unregistered, "lease_acquire", CLAIM), -32003],
    ["Check 2 before 3, finish", () => call(neither, "job_finished", finish), -32003],
    ["Check 2 before 3, renewal", () => call(neither, "lease_renew", { lease_ids: [lease_id] }), -32003],
    ["Check 2 before 3, claim", () => call(neither, "lease_acquire", { ...CLAIM, execution_ids: [execution_id] }), -32003],
    ["Check 3, finish", () => call(stranger, "job_finished", finish), -32005],
    ["Check 3, renewal", () => call(stranger, "lease_renew", { lease_ids: [lease_id] }), -32005],
    ["Check 3, claim", () => call(stranger, "lease_acquire", { ...CLAIM, execution_ids: [execution_id] }), -32005],
  ];
  for (const [name, refuse, code] of refusals) {
    expect(await codeOf(refuse()), name).toBe(code);
    expect(await statusOf(job), name).toBe("cancelling");
  }
  expect(await codeOf(call(worker, "job_finished", finish))).toBe(-32001);
  expect(await statusOf(job)).toBe("cancelled");
});

test("a claim or a renewal whose answer cannot be made changes nothing", async () => {
  const { admin, time, register, newJob, statusOf, attemptsOf } = start();
  const worker = await register();
  const jobs = [await newJob(), await newJob()];
  const { origin } = worker.peer;
  // No URL can be made from this one.
  worker.peer.origin = "nowhere";
  expect(await codeOf(call(worker, "lease_acquire", CLAIM))).toBe(-32603);
  for (const job of jobs) expect([await statusOf(job), await attemptsOf(job)]).toEqual(["queued", []]);

  worker.peer.origin = origin;
  const lease_ids = (await claim(worker)).map((grant) => grant.lease_id);
  expect(lease_ids).toHaveLength(2);
  time.pass(1);
  const before = structuredClone(await Promise.all(jobs.map(attemptsOf)));
  worker.peer.origin = "nowhere";
  expect(await codeOf(call(worker, "lease_renew", { lease_ids }))).toBe(-32603);
  // The expiry that it applied first is undone with the rest.
  expect(await Promise.all(jobs.map(attemptsOf))).toEqual(before);
  for (const job of jobs) expect(await statusOf(job)).toBe("leased");
  // The leases had expired, and stay so.
  for (const job of jobs) expect((await admin.call("job_get", { job_id: job })).job.status).toBe("queued");
  worker.peer.origin = origin;
  expect(await codeOf(call(worker, "lease_renew", { lease_ids }))).toBeNull();
  for (const job of jobs) expect(await statusOf(job)).toBe("leased");
});
