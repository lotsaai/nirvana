// What no request can show: whether a refused or failed call has changed anything. Every request that would show it
// applies the expiry of leases first.
import { expect, test } from "bun:test";
import { gitRef, idempotencyKey, inspectRequest, parseResponse, repositoryUrl } from "@nirvana/wire";
import type { ErrorCode, LeaseGrant, Params, WorkerMethod } from "@nirvana/wire";
import type { WorkerConnection } from "../src/features/connections";
import { createJob, getJob } from "../src/features/jobs";
import { cancelJob, getJobWithExecutions, type LeaseSettings } from "../src/features/leases";
import { addWorker } from "../src/features/workers";
import { createWorkerRpc } from "../src/rpc.ts";

const SETTINGS: LeaseSettings = { leaseTtl: 1, checkpointUrlTtl: 900, announcements: { limit: 1, interval: 5 } };
const TAGS = { os: "linux", arch: "x64", agents: ["claude"], type: "host" } as const;
const CLAIM = { tags: TAGS, capacity: 5, slots: 5, execution_ids: [] };
const FAILED = { reason: "failed", summary: "", usage: { input_tokens: 0, output_tokens: 0 } } as const;
const rpc = createWorkerRpc(SETTINGS);

async function send<M extends WorkerMethod>(connection: WorkerConnection, method: M, text: string) {
  const { text: reply } = await rpc.receive(text, connection);
  return parseResponse(method, reply, inspectRequest(text), "websocket");
}
const call = <M extends WorkerMethod>(connection: WorkerConnection, method: M, params: Params<M>) =>
  send(connection, method, JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
const codeOf = async (response: ReturnType<typeof send>) => {
  const answer = await response;
  return answer.kind === "refusal" ? answer.refusal.code : null;
};

const connect = (worker = addWorker({ host: "host" }).worker_id): WorkerConnection => ({
  worker,
  socket: { send: () => 0, close: () => {} },
  origin: "http://127.0.0.1",
});
async function register(): Promise<WorkerConnection> {
  const connection = connect();
  await call(connection, "worker_subscribe", { version: "1", capacity: 5, tags: TAGS });
  return connection;
}
const newJob = () =>
  createJob({ title: "", prompt: "p", repo: repositoryUrl("https://forge.test/r"), base_ref: gitRef("main") }, SETTINGS.announcements)
    .job_id;
async function claim(connection: WorkerConnection): Promise<readonly LeaseGrant[]> {
  const answer = await call(connection, "lease_acquire", CLAIM);
  if (answer.kind === "refusal") throw new Error(answer.refusal.message);
  return answer.result.leases;
}

test("a call that Checks 1 to 3 refuse does not expire a lease that is due", async () => {
  const [worker, stranger] = [await register(), await register()];
  const job = newJob();
  const [grant] = await claim(worker);
  if (!grant) throw new Error("expected a lease");
  cancelJob({ job_id: job }, SETTINGS.announcements);
  await Bun.sleep(1010);

  const { lease_id, execution_id } = grant;
  const finish = { key: idempotencyKey(crypto.randomUUID()), lease_id, execution_id, result: FAILED };
  const unregistered = connect(worker.worker);
  // Not registered, and not the owner either.
  const neither = connect(stranger.worker);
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
    expect(getJob(job).status, name).toBe("cancelling");
  }
  expect(await codeOf(call(worker, "job_finished", finish))).toBe(-32001);
  expect(getJob(job).status).toBe("cancelled");
});

test("a claim or a renewal whose answer cannot be made changes nothing", async () => {
  const worker = await register();
  const jobs = [newJob(), newJob()];
  const { origin } = worker;
  // No URL can be made from this one.
  const broken = { ...worker, origin: "nowhere" };
  expect(await codeOf(call(broken, "lease_acquire", CLAIM))).toBe(-32603);
  for (const job of jobs) expect(getJobWithExecutions({ job_id: job })).toMatchObject({ job: { status: "queued" }, executions: [] });

  const lease_ids = (await claim({ ...worker, origin })).map((grant) => grant.lease_id);
  expect(lease_ids).toHaveLength(2);
  await Bun.sleep(1010);
  const before = jobs.map((job) => getJobWithExecutions({ job_id: job }).executions);
  expect(await codeOf(call(broken, "lease_renew", { lease_ids }))).toBe(-32603);
  // The leases had expired, and stay so.
  for (const job of jobs) expect(getJob(job).status).toBe("queued");
  expect(jobs.map((job) => getJobWithExecutions({ job_id: job }).executions)).toEqual(before);
  expect(await codeOf(call(worker, "lease_renew", { lease_ids }))).toBeNull();
  for (const job of jobs) expect(getJob(job).status).toBe("leased");
});
