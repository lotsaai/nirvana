import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { connect as connectTcp } from "node:net";
import { parseResponse, subscriptionId } from "@nirvana/wire";
import { VerificationRun } from "../src/index.ts";
import { newExecutionId, newLeaseId, rejection, TAGS, useCleanup } from "./helpers.ts";
import { ADMIN_TOKEN, JOB, newKey, nirvanadBin, refused, startPlane } from "./layer1-helpers.ts";

const defer = useCleanup();
const SUBSCRIBE = { version: "2", capacity: 3, tags: TAGS };
const CLAIM = { tags: TAGS, capacity: 1, slots: 1, execution_ids: [] };
const MB = 1024 ** 2;
const YEAR = 365 * 24 * 3600;

test("nirvanad on port 0 logs its URL, and is ready there", async () => {
  const run = new VerificationRun(`layer1-${Bun.randomUUIDv7()}`);
  defer(() => rmSync(run.evidence.dir, { recursive: true, force: true }));
  defer(() => run.cleanup());
  const { env } = run.newInstance("nirvanad");
  const child = Bun.spawn([nirvanadBin()], {
    env: { ...env, NIRVANA_ADMIN_TOKEN: ADMIN_TOKEN, NIRVANA_LISTEN_ADDR: "127.0.0.1:0" },
    stdout: "pipe",
  });
  defer(async () => {
    child.kill();
    await child.exited;
  });
  let log = "";
  for await (const chunk of child.stdout) {
    log += Buffer.from(chunk).toString();
    if (log.includes("\n")) break;
  }
  const [url = ""] = /http:\S+/u.exec(log) ?? [];
  const health = await fetch(`${url}/healthz`);
  expect([health.status, await health.json()]).toEqual([200, { status: "ok" }]);
});

test.each([
  ["NIRVANA_ADMIN_TOKEN", ""],
  ["NIRVANA_DATA_DIR", ""],
  ["NIRVANA_LEASE_TTL_SECONDS", "0"],
  ["NIRVANA_LEASE_TTL_SECONDS", String(Number.MAX_SAFE_INTEGER)],
  ["NIRVANA_CHECKPOINT_URL_TTL_SECONDS", String(Number.MAX_SAFE_INTEGER)],
  ["NIRVANA_NOTIFY_INTERVAL_SECONDS", String(Number.MAX_SAFE_INTEGER)],
  ["NIRVANA_NOTIFY_LIMIT", "1.5"],
  ["NIRVANA_LISTEN_ADDR", "127.0.0.1"],
])("nirvanad does not start with %s=%p, and names the variable", async (name, value) => {
  const env = { PATH: process.env.PATH, NIRVANA_ADMIN_TOKEN: "a", NIRVANA_DATA_DIR: "/nonexistent", NIRVANA_LISTEN_ADDR: "127.0.0.1:0" };
  const child = Bun.spawn([nirvanadBin()], { env: { ...env, [name]: value }, stdout: "ignore", stderr: "pipe" });
  defer(() => child.kill());
  expect(await child.stderr.text()).toContain(name);
  expect(await child.exited).not.toBe(0);
});

test("multi-year durations still give valid timestamps", async () => {
  const { create, join } = await startPlane(defer, {
    leaseTtlSeconds: 2 * YEAR,
    checkpointUrlTtlSeconds: 2 * YEAR,
    notifyIntervalSeconds: 2 * YEAR,
  });
  const worker = await join();
  await create();
  expect(await worker.renew(await worker.claimOne())).toMatchObject({ status: "active" });
});

test("the claim answers with the documented defaults", async () => {
  const { join, admin } = await startPlane(defer);
  const worker = await join();
  expect(await worker.socket.call("lease_acquire", CLAIM)).toEqual({ lease_ttl: 30, notify_interval: 5, leases: [] });
  await admin.healthz();
});

test("a missing, wrong or foreign token is refused before the body is read or the socket is opened", async () => {
  const { http, connect, addWorker } = await startPlane(defer);
  const { token } = await addWorker();
  for (const wrong of [null, "wrong"]) {
    expect(await rejection(connect(wrong))).toMatchObject({ status: 401, refusal: { code: -32000 } });
    await refused(http(wrong).call("job_list", {}), -32000);
  }
  // Workers have no HTTP endpoint. Not even invalid JSON is looked at.
  expect(await http(token).raw("job_list", "{")).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32000 } });
});

test("a method of the other principal is unauthorized, whatever its params", async () => {
  const { admin, connect, join } = await startPlane(defer);
  const worker = await join();
  const adminSocket = await connect(ADMIN_TOKEN);
  await refused(worker.socket.call("job_list", {}), -32000);
  await refused(adminSocket.call("lease_acquire", CLAIM), -32000);
  await refused(admin.call("lease_acquire", CLAIM), -32000);
  const invalid = '{"jsonrpc":"2.0","id":1,"method":"lease_renew","params":5}';
  expect(await admin.raw("lease_renew", invalid)).toMatchObject({ id: 1, refusal: { code: -32000 } });
  expect((await adminSocket.call("job_list", {})).items).toEqual([]);
});

test("ids are echoed with value and type, and what is not a request is refused, over both transports", async () => {
  const { admin, connect } = await startPlane(defer);
  for (const client of [admin, await connect(ADMIN_TOKEN)]) {
    for (const id of ["1", 1, "a", 0, -1, Number.MAX_SAFE_INTEGER]) {
      const text = JSON.stringify({ jsonrpc: "2.0", id, method: "job_list", params: {} });
      expect(await client.raw("job_list", text)).toEqual({ kind: "result", id, result: { items: [], next: null } });
    }
    for (const [text, code] of [
      ["{", -32700],
      ["[]", -32600],
      ['{"jsonrpc":"2.0","id":1,"method":"nope","params":{}}', -32601],
      ['{"jsonrpc":"2.0","id":1,"method":"forge_find_pr","params":{}}', -32601],
      ['{"jsonrpc":"2.0","id":1,"method":"job_list","params":{"limit":0}}', -32602],
    ] as const) {
      expect(await client.raw("job_list", text)).toMatchObject({ kind: "refusal", refusal: { code } });
    }
  }
});

test("a request beyond 8 MB is refused with its id, and one below it is accepted", async () => {
  const { admin, connect } = await startPlane(defer);
  const request = (bytes: number) =>
    JSON.stringify({ jsonrpc: "2.0", id: "big", method: "job_create", params: { ...JOB, prompt: "x".repeat(bytes) } });
  for (const client of [admin, await connect(ADMIN_TOKEN)]) {
    expect(await client.raw("job_create", request(8 * MB))).toMatchObject({ id: "big", refusal: { code: -32602 } });
    expect(await client.raw("job_create", request(8 * MB - 1000))).toMatchObject({ kind: "result" });
    expect(await client.raw("job_create", `{${"x".repeat(8 * MB)}`)).toMatchObject({ id: null, refusal: { code: -32602 } });
  }
  // These are not read to their end, so an id is not known.
  for (const text of [request(17 * MB), `{${"x".repeat(17 * MB)}`]) {
    expect(await admin.raw("job_create", text)).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32602 } });
  }
  expect((await admin.call("job_list", {})).items).toHaveLength(2);
});

test("registration stores what the worker states, and ends with worker_unsubscribe or the socket", async () => {
  const { admin, addWorker, connect, summaryOf } = await startPlane(defer);
  const account = await addWorker();
  const unknown = { active: false, version: null, tags: null, capacity: null, jobs: [] };
  expect(await summaryOf(account)).toEqual({ id: account.id, host: "host", ...unknown });

  const socket = await connect(account.token);
  expect((await summaryOf(account)).active).toBe(false);
  const subscription = await socket.call("worker_subscribe", SUBSCRIBE);
  expect(await summaryOf(account)).toEqual({ id: account.id, host: "host", active: true, ...SUBSCRIBE, jobs: [] });

  expect(await socket.call("worker_unsubscribe", { subscription: subscriptionId("other") })).toBe(false);
  expect(await socket.call("worker_unsubscribe", { subscription })).toBe(true);
  expect(await summaryOf(account)).toMatchObject({ active: false, ...SUBSCRIBE });
  await refused(socket.call("lease_acquire", CLAIM), -32003);
  expect(await socket.call("worker_unsubscribe", { subscription })).toBe(false);

  await socket.call("worker_subscribe", SUBSCRIBE);
  expect(await socket.call("lease_acquire", CLAIM)).toMatchObject({ leases: [] });
  await socket.close();
  expect(await summaryOf(account)).toMatchObject({ active: false });
  await admin.healthz();
});

test("every call of an unregistered worker is not_connected, after its content is checked", async () => {
  const { addWorker, connect } = await startPlane(defer);
  const socket = await connect((await addWorker()).token);
  const ids = { key: newKey(), execution_id: newExecutionId(), lease_id: newLeaseId() };
  await refused(socket.call("lease_acquire", CLAIM), -32003);
  await refused(socket.call("lease_acquire", { ...CLAIM, slots: 2 }), -32602);
  await refused(socket.call("lease_renew", { lease_ids: [ids.lease_id] }), -32003);
  await refused(socket.call("job_publishing", ids), -32003);
  const failed = { reason: "failed", summary: "", usage: { input_tokens: 0, output_tokens: 0 } } as const;
  await refused(socket.call("job_finished", { ...ids, result: failed }), -32003);
  const noTags =
    '{"jsonrpc":"2.0","id":1,"method":"lease_acquire","params":{"tags":{"os":"linux"},"capacity":1,"slots":1,"execution_ids":[]}}';
  expect(await socket.raw("lease_acquire", noTags)).toMatchObject({ refusal: { code: -32602 } });
});

test("a newer registration closes the older socket only", async () => {
  const { join, summaryOf } = await startPlane(defer);
  const older = await join();
  const neighbour = await join();
  const newer = await join(TAGS, older);
  expect(await older.socket.closed).toEqual({ code: 4001, reason: "superseded" });
  expect(await newer.claim()).toEqual([]);
  expect(await neighbour.claim()).toEqual([]);
  expect((await summaryOf(newer)).active).toBe(true);
});

/** A WebSocket text frame of a client, with a mask of zeros. */
function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text);
  const header = Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 255, 0, 0, 0, 0]);
  return Buffer.concat([header, payload]);
}

test("what a superseded socket still sends is dropped, and its late close leaves the newer one registered", async () => {
  const { url, addWorker, join, create, jobOf, summaryOf } = await startPlane(defer);
  const account = await addWorker();
  // This client does not answer the close, so its socket stays open.
  const socket = connectTcp(Number(new URL(url).port), "127.0.0.1");
  defer(() => void socket.destroy());
  const received: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => received.push(chunk));
  const until = async (text: string) => {
    const deadline = Date.now() + 3000;
    while (!Buffer.concat(received).includes(text)) {
      if (Date.now() > deadline) throw new Error(`nothing with "${text}" arrived`);
      await Bun.sleep(2);
    }
  };
  const send = (method: string, params: object) =>
    socket.write(clientFrame(JSON.stringify({ jsonrpc: "2.0", id: method, method, params })));
  socket.write(
    [
      "GET /rpc HTTP/1.1",
      "Host: x",
      `Authorization: Bearer ${account.token}`,
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      `Sec-WebSocket-Key: ${randomBytes(16).toString("base64")}`,
      "\r\n",
    ].join("\r\n"),
  );
  await until("101 Switching");
  send("worker_subscribe", SUBSCRIBE);
  await until('"result"');

  const newer = await join(TAGS, account);
  await until("superseded");
  const job = await create();
  send("lease_acquire", CLAIM);
  send("worker_subscribe", SUBSCRIBE);
  await Bun.sleep(50);
  expect((await jobOf(job)).status).toBe("queued");
  expect(Buffer.concat(received).includes("lease_ttl")).toBe(false);

  socket.destroy();
  await Bun.sleep(50);
  expect((await summaryOf(newer)).active).toBe(true);
  expect(await newer.claim()).toHaveLength(1);
});

test("unknown routes and methods are no part of the endpoint", async () => {
  const { url } = await startPlane(defer);
  const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  expect((await fetch(`${url}/nope`)).status).toBe(404);
  expect((await fetch(`${url}/rpc`, { headers })).status).toBe(426);
  expect((await fetch(`${url}/rpc`, { method: "DELETE", headers })).status).toBe(405);
  const refusal = await fetch(`${url}/rpc`);
  expect(refusal.status).toBe(401);
  const sent = { kind: "malformed", id: null } as const;
  expect(parseResponse("job_list", await refusal.text(), sent, "http")).toMatchObject({ refusal: { code: -32000 } });
});
