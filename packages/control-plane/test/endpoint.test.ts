import { expect, test } from "bun:test";
import { MAX_REQUEST_BYTES, executionId, timestamp } from "@nirvana/wire";
import {
  createControlPlane,
  createEndpoint,
  createMemoryCheckpoints,
  createMemoryState,
  DEFAULT_LEASES,
  type EndpointPeer,
  MAX_READ_BYTES,
  maxDuration,
} from "../src/index.ts";
import { Clock, identities } from "./helpers.ts";

const ADMIN = "admin-token";
const ORIGIN = "http://control.test";
const LIST = '{"jsonrpc":"2.0","id":1,"method":"job_list","params":{}}';
const EXECUTION = executionId("01950000-0000-7000-8000-00000000000a");
const UNAUTHORIZED = { status: 401, body: { id: null, error: { code: -32000 } } };

function start() {
  const time = new Clock();
  const logged: string[] = [];
  const log = (_level: string, message: string) => void logged.push(message);
  const checkpoints = createMemoryCheckpoints({ secret: new Uint8Array(32).fill(7), time });
  const effects = { state: createMemoryState(), checkpoints, identities, time, log };
  const control = createControlPlane({ adminToken: ADMIN, leases: DEFAULT_LEASES }, effects);
  const endpoint = createEndpoint({ control, checkpoints, log });
  const request = (path: string, init: RequestInit = {}, token: string | null = ADMIN) =>
    new Request(`${ORIGIN}${path}`, { ...init, headers: { ...init.headers, ...(token && { Authorization: `Bearer ${token}` }) } });
  /** The response when nothing can be upgraded. */
  async function fetched(sent: Request): Promise<Response> {
    const response = await endpoint.fetch(sent, () => false);
    if (!response) throw new Error("expected a response");
    return response;
  }
  const answerOf = async (sent: Request) => {
    const response = await fetched(sent);
    return { status: response.status, body: await response.json() };
  };
  async function open(token: string) {
    const opened: { peer: EndpointPeer | null } = { peer: null };
    const response = await endpoint.fetch(request("/rpc", {}, token), (peer) => {
      opened.peer = peer;
      return true;
    });
    expect(response).toBeUndefined();
    if (!opened.peer) throw new Error("expected a peer");
    const sent: string[] = [];
    const closed: [number, string | undefined][] = [];
    opened.peer.opened({ send: (text) => void sent.push(text), close: (code, reason) => void closed.push([code, reason]) });
    return { peer: opened.peer, sent, closed };
  }
  return { time, logged, checkpoints, control, request, fetched, answerOf, open };
}

test("only the known routes and methods are served", async () => {
  const { request, fetched, answerOf } = start();
  expect(await answerOf(request("/healthz", {}, null))).toEqual({ status: 200, body: { status: "ok" } });
  expect((await fetched(request("/healthz", { method: "POST" }))).status).toBe(404);
  expect((await fetched(request("/nope"))).status).toBe(404);
  const deleted = await fetched(request("/rpc", { method: "DELETE" }));
  expect([deleted.status, deleted.headers.get("allow")]).toEqual([405, "GET, POST"]);
  const plain = await fetched(request("/rpc"));
  expect([plain.status, plain.headers.get("upgrade")]).toEqual([426, "websocket"]);
});

test("a missing or wrong token is refused for every method, and a worker has no HTTP endpoint", async () => {
  const { request, answerOf, control } = start();
  const reply = await control.admin(ADMIN, '{"jsonrpc":"2.0","id":1,"method":"worker_add","params":{"host":"h"}}');
  const { token } = JSON.parse(reply.text).result;
  for (const wrong of [null, "wrong"]) {
    expect(await answerOf(request("/rpc", { method: "POST", body: LIST }, wrong))).toMatchObject(UNAUTHORIZED);
    expect(await answerOf(request("/rpc", {}, wrong))).toMatchObject(UNAUTHORIZED);
  }
  // The body is not even read.
  const fromWorker = request("/rpc", { method: "POST", body: "{" }, token);
  expect(await answerOf(fromWorker)).toMatchObject(UNAUTHORIZED);
  expect(fromWorker.bodyUsed).toBe(false);
  const basic = new Request(`${ORIGIN}/rpc`, { headers: { Authorization: `Basic ${ADMIN}` } });
  expect(await answerOf(basic)).toMatchObject(UNAUTHORIZED);
});

test("an admin request is answered, and an oversized one is refused with its id while it can be read", async () => {
  const { request, answerOf } = start();
  const post = (body: string) => answerOf(request("/rpc", { method: "POST", body }));
  expect(await post(LIST)).toMatchObject({ status: 200, body: { id: 1, result: { items: [], next: null } } });
  const padded = (length: number) => LIST.replace("{}", `{"x":"${"x".repeat(length)}"}`);
  expect(await post(padded(MAX_REQUEST_BYTES))).toMatchObject({ body: { id: 1, error: { code: -32602 } } });
  expect(await post(padded(MAX_READ_BYTES))).toMatchObject({ body: { id: null, error: { code: -32602 } } });
  const declared = request("/rpc", { method: "POST", body: LIST, headers: { "Content-Length": String(MAX_READ_BYTES + 1) } });
  expect(await answerOf(declared)).toMatchObject({ body: { id: null, error: { code: -32602 } } });
  expect(declared.bodyUsed).toBe(false);
});

test("a socket answers the admin and a worker, and what is not text is not JSON", async () => {
  const { open, control } = start();
  const admin = await open(ADMIN);
  await admin.peer.received(LIST);
  await admin.peer.received(null);
  expect(admin.sent.map((text) => JSON.parse(text))).toMatchObject([{ id: 1, result: { items: [] } }, { error: { code: -32700 } }]);
  const reply = await control.admin(ADMIN, '{"jsonrpc":"2.0","id":1,"method":"worker_add","params":{"host":"h"}}');
  const { token } = JSON.parse(reply.text).result;
  const tags = { os: "linux", arch: "x64", agents: ["claude"], type: "host" };
  const subscribe = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "worker_subscribe", params: { version: "1", capacity: 1, tags } });
  const [first, second] = [await open(token), await open(token)];
  await first.peer.received(subscribe);
  expect(first.sent.map((text) => JSON.parse(text))).toMatchObject([{ id: 2, result: expect.any(String) }]);
  await second.peer.received(subscribe);
  expect([first.closed, second.closed]).toEqual([[[4001, "superseded"]], []]);
  const isActive = async () =>
    JSON.parse((await control.admin(ADMIN, '{"jsonrpc":"2.0","id":3,"method":"worker_list","params":{}}')).text).result.items[0].active;
  expect(await isActive()).toBe(true);
  second.peer.closed();
  expect(await isActive()).toBe(false);
});

test("a signed URL is good for its method, its object and its time only", async () => {
  const { checkpoints, fetched, time } = start();
  const expiresAt = timestamp(new Date(time.now().getTime() + 60_000).toISOString());
  const { url } = checkpoints.grantUpload(EXECUTION, expiresAt, ORIGIN);
  const { url: download } = checkpoints.grantDownload(EXECUTION, expiresAt, ORIGIN);
  const headers = { "Content-Type": "application/zstd" };
  const put = async (to: string, init: RequestInit = {}) =>
    (await fetched(new Request(to, { method: "PUT", body: "abc", headers, ...init }))).status;
  expect((await fetched(new Request(download))).status).toBe(404);
  expect(await put(download)).toBe(403);
  expect((await fetched(new Request(url))).status).toBe(403);
  expect(await put(url.replace("00000000000a", "00000000000b"))).toBe(403);
  expect(await put(url.replace(/expires=[^&]*/u, "expires=2999-01-01T00:00:00.000Z"))).toBe(403);
  expect(await put(url.replace(/&signature=.*/u, ""))).toBe(403);
  expect(await checkpoints.exists(EXECUTION)).toBe(false);
  expect(await put(url)).toBe(200);
  expect(await checkpoints.exists(EXECUTION)).toBe(true);
  const stored = await fetched(new Request(download));
  expect([stored.status, await stored.text()]).toEqual([200, "abc"]);
  time.pass(60);
  expect(await put(url)).toBe(403);
  expect((await fetched(new Request(download))).status).toBe(403);
});

test("an upload with the wrong type or an invalid or incomplete length stores nothing", async () => {
  const { checkpoints, fetched, time } = start();
  const expiresAt = timestamp(new Date(time.now().getTime() + 60_000).toISOString());
  const { url } = checkpoints.grantUpload(EXECUTION, expiresAt, ORIGIN);
  const status = async (headers: Record<string, string>) =>
    (await fetched(new Request(url, { method: "PUT", body: "abc", headers }))).status;
  const type = { "Content-Type": "application/zstd" };
  expect(await status({ "Content-Type": "text/plain" })).toBe(400);
  expect(await status({ ...type, "Content-Length": "x" })).toBe(400);
  expect(await status({ ...type, "Content-Length": "100" })).toBe(400);
  expect(await status({ ...type, "Content-Length": String(5 * 1024 ** 3 - 5 * 1024 ** 2 + 1) })).toBe(413);
  const interrupted = new AbortController();
  const request = new Request(url, { method: "PUT", headers: type, body: "abc", signal: interrupted.signal });
  interrupted.abort();
  expect((await fetched(request)).status).toBe(400);
  expect(await checkpoints.exists(EXECUTION)).toBe(false);
  expect(await status({ ...type, "Content-Length": "3" })).toBe(200);
});

test("the longest duration still gives a timestamp with a year of four digits", () => {
  const now = new Date("2026-03-04T05:06:07.000Z");
  const end = (seconds: number) => new Date(now.getTime() + seconds * 1000).toISOString();
  expect(end(maxDuration(now))).toBe("9999-01-01T00:00:00.000Z");
  expect(DEFAULT_LEASES).toEqual({ leaseTtl: 30, checkpointUrlTtl: 900, announcements: { limit: 1, interval: 5 } });
});
