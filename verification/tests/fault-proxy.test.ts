import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { RefusalError } from "@nirvana/wire";
import WebSocket from "ws";
import { FaultProxy, SocketClient, SocketClosed, UpgradeRefused } from "../src/index.ts";
import { newExecutionId, rejection, scratchEvidence, TAGS, useCleanup } from "./helpers.ts";
import { ADMIN_TOKEN, checkpoint, COMPLETED, idsOf, startOf, startPlane, TestWorker, upload } from "./layer1-helpers.ts";

const defer = useCleanup();
const SUBSCRIBE = { version: "1", capacity: 5, tags: TAGS };

/** A worker that reaches a real control plane through the proxy. */
async function proxied() {
  const plane = await startPlane(defer);
  const evidence = scratchEvidence(defer);
  const proxy = await FaultProxy.start({ upstream: plane.url, evidence });
  defer(() => proxy.stop());
  const { id, token } = await plane.addWorker();
  const connect = async (own: string | null = token, callTimeoutMs = 300) => {
    const socket = await SocketClient.open({ url: proxy.url, token: own, evidence, label: "worker", callTimeoutMs });
    defer(() => socket.close());
    return socket;
  };
  const join = async () => {
    const socket = await connect();
    await socket.call("worker_subscribe", SUBSCRIBE);
    return new TestWorker(id, token, socket, TAGS);
  };
  return { ...plane, evidence, proxy, connect, workerId: id, joinProxied: join };
}

test("without faults everything gets through, and is observed", async () => {
  const { proxy, evidence, joinProxied, create, jobOf, admin } = await proxied();
  expect(await (await fetch(`${proxy.url}/healthz`)).json()).toEqual({ status: "ok" });
  const worker = await joinProxied();
  const job = await create();
  await worker.socket.waitForNotification("job_available");
  const grant = await worker.claimOne();
  expect(new URL(grant.checkpoint_upload.url).origin).toBe(proxy.url);
  await worker.start(grant);
  const archive = await checkpoint();
  expect(await upload(grant.checkpoint_upload, archive)).toBe(200);
  await worker.publish(grant);
  await worker.finish(grant, COMPLETED);
  expect((await jobOf(job)).status).toBe("completed");

  const methods = ["worker_subscribe", "lease_acquire", "job_started", "job_publishing", "job_finished"] as const;
  expect(proxy.calls).toMatchObject(methods.map((method) => ({ method, connection: 1, refusal: null })));
  expect(proxy.transfers).toMatchObject([{ operation: "PUT", execution: grant.execution_id, status: 200 }]);
  expect(Buffer.from(proxy.uploaded(grant.execution_id)).equals(archive)).toBe(true);
  const trace = readFileSync(join(evidence.dir, "rpc-trace.jsonl"), "utf8");
  expect(trace).toContain("fault-proxy#1");
  expect(trace).not.toContain("signature=");
  await admin.healthz();
});

test("a refused upgrade and an unknown path are passed on as they are", async () => {
  const { proxy, connect } = await proxied();
  const error = await rejection(connect("wrong"));
  expect(error).toBeInstanceOf(UpgradeRefused);
  expect(error).toMatchObject({ status: 401, refusal: { code: -32000 } });
  expect((await fetch(`${proxy.url}/ws`)).status).toBe(404);
  const body = '{"jsonrpc":"2.0","id":1,"method":"job_list","params":{}}';
  const headers = { Authorization: `Bearer ${ADMIN_TOKEN}` };
  const listed = await fetch(`${proxy.url}/rpc`, { method: "POST", headers, body });
  expect(await listed.json()).toMatchObject({ id: 1, result: { items: [] } });
});

test("a call can lose its answer, or its connection, after it took effect", async () => {
  const { proxy, joinProxied, create, jobOf } = await proxied();
  const worker = await joinProxied();
  const job = await create();
  const grant = await worker.claimOne();
  const start = startOf(grant);
  proxy.failNext("job_started", { kind: "lose_response" });
  expect((await rejection(worker.socket.call("job_started", start))).message).toContain("no response to job_started");
  expect((await jobOf(job)).status).toBe("running");
  expect(await worker.socket.call("job_started", start)).toEqual({ status: "ok" });

  proxy.failNext("lease_renew", { kind: "drop_connection" });
  expect(await rejection(worker.renew(grant))).toBeInstanceOf(SocketClosed);
  const again = await joinProxied();
  expect(await again.renew(grant)).toMatchObject({ status: "active" });
  expect(proxy.callsOf("lease_renew").map(({ connection, refusal }) => [connection, refusal])).toEqual([
    [1, null],
    [2, null],
  ]);
});

test("a transient error keeps the call from the control plane", async () => {
  const { proxy, joinProxied, create, jobOf } = await proxied();
  const worker = await joinProxied();
  const job = await create();
  proxy.failNext("lease_acquire", { kind: "transient_error" });
  const error = await rejection(worker.claim());
  expect(error).toBeInstanceOf(RefusalError);
  expect(error).toMatchObject({ refusal: { code: -32603 } });
  expect((await jobOf(job)).status).toBe("queued");
  expect(proxy.callsOf("lease_acquire")[0]?.refusal).toBeUndefined();
  expect(await worker.claim()).toHaveLength(1);
});

test("a call and an answer can be held, while others get through", async () => {
  const { proxy, joinProxied, create, jobOf } = await proxied();
  const worker = await joinProxied();
  const job = await create();
  const grant = await worker.claimOne();
  const [call, answer] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  proxy.failNext("job_started", { kind: "hold_call", until: call.promise });
  const started = worker.start(grant);
  await worker.renew(grant);
  expect((await jobOf(job)).status).toBe("leased");
  call.resolve(null);
  await started;
  expect((await jobOf(job)).status).toBe("running");

  proxy.failNext("lease_renew", { kind: "hold_response", until: answer.promise });
  const held = worker.renew(grant);
  expect(await Promise.race([held, Bun.sleep(50)])).toBeUndefined();
  answer.resolve(null);
  expect(await held).toMatchObject({ status: "active" });
});

test("a URL that got a 403 stays refused, and a renewed one works", async () => {
  const { proxy, joinProxied, create } = await proxied();
  const worker = await joinProxied();
  await create();
  const grant = await worker.claimOne();
  proxy.failTransfers("PUT", 403, 503);
  const old = grant.checkpoint_upload;
  const { checkpoint_upload: fresh = old } = await worker.renew(grant);
  expect([await upload(old), await upload(old), await upload(fresh), await upload(old), await upload(fresh)]).toEqual([
    403, 403, 503, 403, 200,
  ]);
  expect(proxy.transfers.map(({ status }) => status)).toEqual([403, 403, 503, 403, 200]);
});

test("a transfer can be cut off, and stores nothing", async () => {
  const { proxy, joinProxied, create } = await proxied();
  const worker = await joinProxied();
  await create();
  const grant = await worker.claimOne();
  proxy.failTransfers("PUT", "abort");
  await rejection(upload(grant.checkpoint_upload));
  expect(() => proxy.uploaded(grant.execution_id)).toThrow("was uploaded");
  // Only that connection was lost.
  expect(await worker.renew(grant)).toMatchObject({ status: "active" });
  expect(await upload(grant.checkpoint_upload)).toBe(200);
});

test("a frozen network lets no call, ping or pong through, and leaves the connection open", async () => {
  const { proxy, connect } = await proxied();

  const socket = new WebSocket(`${proxy.url.replace("http", "ws")}/rpc`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
  defer(() => socket.terminate());
  const pongs: number[] = [];
  const opened = Promise.withResolvers<null>();
  const closed = Promise.withResolvers<null>();
  socket.on("open", () => opened.resolve(null));
  socket.on("close", () => closed.resolve(null));
  socket.on("pong", () => pongs.push(Date.now()));
  await opened.promise;
  socket.ping();
  await Bun.sleep(50);
  expect(pongs).toHaveLength(1);

  proxy.freeze();
  socket.ping();
  await Bun.sleep(100);
  expect(pongs).toHaveLength(1);
  expect(socket.readyState).toBe(WebSocket.OPEN);
  proxy.thaw();
  await closed.promise;
  await (await connect()).call("worker_subscribe", SUBSCRIBE);
});

test("offline refuses connections until it is online again, at the same address", async () => {
  const { proxy, joinProxied, connect, summaryOf, workerId } = await proxied();
  const worker = await joinProxied();
  const { url } = proxy;
  await proxy.goOffline();
  await worker.socket.closed;
  await Bun.sleep(50);
  expect((await summaryOf({ id: workerId })).active).toBe(false);
  expect(await rejection(connect())).toBeInstanceOf(SocketClosed);
  await proxy.goOnline();
  expect(proxy.url).toBe(url);
  await joinProxied();
});

test("a frame that is no request object reaches the control plane, which refuses it", async () => {
  const { connect } = await proxied();
  const socket = await connect();
  await socket.call("worker_subscribe", SUBSCRIBE);
  expect(await socket.raw("lease_renew", "{not json")).toMatchObject({ kind: "refusal", refusal: { code: -32700 } });
  expect(await socket.raw("lease_renew", "null")).toMatchObject({ kind: "refusal", refusal: { code: -32600 } });
  expect(await socket.call("worker_subscribe", SUBSCRIBE)).toBeString();
});

test("an upload without a Content-Length is refused, as object storage does", async () => {
  const { proxy, joinProxied, create } = await proxied();
  const worker = await joinProxied();
  await create();
  const { checkpoint_upload, execution_id } = await worker.claimOne();
  const bytes = await checkpoint();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  const chunked = await fetch(checkpoint_upload.url, { method: "PUT", headers: { "Content-Type": "application/zstd" }, body });
  expect(chunked.status).toBe(411);
  expect(proxy.transfers.map(({ status }) => status)).toEqual([411]);
  expect(() => proxy.uploaded(execution_id)).toThrow("was uploaded");
});

test("an upload that is cut off has reached the control plane in part, with its whole length declared", async () => {
  const received: Buffer[] = [];
  const ended = Promise.withResolvers<null>();
  const plane = createServer((socket) => {
    socket.on("data", (bytes: Buffer) => received.push(bytes));
    socket.on("error", () => {});
    socket.on("close", () => ended.resolve(null));
  });
  const listening = Promise.withResolvers<null>();
  plane.listen(0, "127.0.0.1", () => listening.resolve(null));
  defer(() => void plane.close());
  await listening.promise;
  const address = plane.address();
  if (address === null || typeof address === "string") throw new Error("the server has no port");
  const proxy = await FaultProxy.start({ upstream: `http://127.0.0.1:${address.port}`, evidence: scratchEvidence(defer) });
  defer(() => proxy.stop());

  proxy.failTransfers("PUT", "abort");
  const body = "x".repeat(1000);
  await rejection(fetch(`${proxy.url}/checkpoints/${newExecutionId()}`, { method: "PUT", body }));
  expect(proxy.transfers.map(({ status }) => status)).toEqual(["abort"]);
  await ended.promise;
  const [head = "", part = ""] = Buffer.concat(received).toString().split("\r\n\r\n");
  expect(head).toMatch(/^content-length: 1000$/imu);
  expect(part.length).toBeGreaterThan(0);
  expect(part.length).toBeLessThan(body.length);
});

test("after stop nothing listens, and no connection is left", async () => {
  const { proxy, joinProxied } = await proxied();
  const worker = await joinProxied();
  await proxy.stop();
  await worker.socket.closed;
  await rejection(fetch(`${proxy.url}/healthz`));
});

test("waiting for a call or a transfer finds what has already happened", async () => {
  const { proxy, joinProxied, create } = await proxied();
  const worker = await joinProxied();
  await create();
  const grant = await worker.claimOne();
  await upload(grant.checkpoint_upload);
  expect((await proxy.waitForCall("lease_acquire")).params.slots).toBe(5);
  expect((await proxy.waitForTransfer("PUT")).status).toBe(200);
  expect((await rejection(proxy.waitForCall("job_finished", { timeoutMs: 10 }))).message).toContain("call of job_finished");
  expect(idsOf(grant).lease_id).toBe(grant.lease_id);
});
