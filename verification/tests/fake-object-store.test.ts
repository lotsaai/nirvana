import { expect, test } from "bun:test";
import { connect } from "node:net";
import { timestamp } from "@nirvana/wire";
import { FakeObjectStore } from "../src/fake-object-store.ts";
import { RecordLog } from "../src/waiting.ts";
import { inSeconds, newExecutionId, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const BYTES = new Uint8Array([0, 255, 1]);
const HEADERS = { "Content-Type": "application/zstd" };

function start() {
  const store = new FakeObjectStore();
  defer(() => store.stop());
  const execution = newExecutionId();
  return {
    store,
    execution,
    put: store.signedUrl(execution, "PUT", inSeconds(60)).url,
    get: store.signedUrl(execution, "GET", inSeconds(60)).url,
  };
}
const upload = async (url: string, headers: Record<string, string> = HEADERS) =>
  (await fetch(url, { method: "PUT", body: BYTES, headers })).status;

test("an uploaded checkpoint is downloaded to the byte", async () => {
  const { store, execution, put, get } = start();
  expect((await fetch(get)).status).toBe(404);
  expect(store.has(execution)).toBe(false);
  expect(await upload(put)).toBe(200);
  const download = await fetch(get);
  expect(download.headers.get("content-type")).toBe("application/zstd");
  expect(await download.bytes()).toEqual(BYTES);
  expect(store.bytes(execution)).toEqual(BYTES);
  expect(store.requests.map(({ method, status }) => [method, status])).toEqual([
    ["GET", 404],
    ["PUT", 200],
    ["GET", 200],
  ]);
  expect(store.requests.map(({ url }) => url)).toEqual([get, put, get]);
});

test("a test can put a checkpoint itself", async () => {
  const { store, execution, get } = start();
  store.put(execution, BYTES);
  expect(await (await fetch(get)).bytes()).toEqual(BYTES);
});

test("a URL is good for one method, one execution, its signature and its time", async () => {
  const { store, execution, put, get } = start();
  expect(await upload(get)).toBe(403);
  expect((await fetch(put)).status).toBe(403);
  expect((await fetch(put, { method: "POST" })).status).toBe(403);
  expect(await upload(put.replace(execution, newExecutionId()))).toBe(403);
  expect(await upload(`${put}0`)).toBe(403);
  expect(await upload(store.signedUrl(execution, "PUT", inSeconds(-1)).url)).toBe(403);
  expect(store.has(execution)).toBe(false);
});

test("a URL whose time Date.parse cannot read is expired", async () => {
  const { store, execution } = start();
  const leapSecond = timestamp("2099-12-31T23:59:60.000Z");
  expect(Date.parse(leapSecond)).toBeNaN();
  expect(await upload(store.signedUrl(execution, "PUT", leapSecond).url)).toBe(403);
  expect(store.has(execution)).toBe(false);
});

test("an upload needs the content type of a checkpoint", async () => {
  const { store, execution, put } = start();
  expect(await upload(put, { "Content-Type": "application/octet-stream" })).toBe(400);
  expect(store.has(execution)).toBe(false);
});

test("faults are used in order, each by its own operation", async () => {
  const { store, execution, put, get } = start();
  store.failNext("PUT", 503);
  store.failNext("PUT", 404);
  store.failNext("GET", 404);
  expect(await upload(put)).toBe(503);
  expect(await upload(put)).toBe(404);
  expect(store.has(execution)).toBe(false);
  expect(await upload(put)).toBe(200);
  expect((await fetch(get)).status).toBe(404);
  expect((await fetch(get)).status).toBe(200);
});

test("a URL that got an injected 403 stays refused, and only a newly signed one works", async () => {
  const { store, execution } = start();
  store.put(execution, BYTES);
  const send = { PUT: (url: string) => upload(url), GET: async (url: string) => (await fetch(url)).status };
  for (const operation of ["PUT", "GET"] as const) {
    const expiresAt = inSeconds(60);
    const refused = store.signedUrl(execution, operation, expiresAt).url;
    store.failNext(operation, 403);
    expect(await send[operation](refused)).toBe(403);
    expect(await send[operation](refused)).toBe(403);
    // Even one that is signed for the same time is another URL.
    const renewed = store.signedUrl(execution, operation, expiresAt).url;
    expect(renewed).not.toBe(refused);
    expect(await send[operation](renewed)).toBe(200);
    expect(await send[operation](refused)).toBe(403);
    expect(store.requests.slice(-4).map(({ url }) => url)).toEqual([refused, refused, renewed, refused]);
  }
});

test("a request that is wrong itself gets its own refusal, and uses up no fault", async () => {
  const { store, execution, put } = start();
  store.failNext("PUT", 503);
  expect(await upload(`${put}0`)).toBe(403);
  expect(await upload(put.replace(execution, newExecutionId()))).toBe(403);
  expect(await upload(store.signedUrl(execution, "PUT", inSeconds(-1)).url)).toBe(403);
  expect(await upload(put, { "Content-Type": "application/octet-stream" })).toBe(400);
  expect(await upload(put.replace(execution, "not-an-id"))).toBe(404);
  expect(await upload(put.replace("/checkpoints/", "/other/"))).toBe(404);
  expect(await upload(new URL("/checkpoints/", put).href)).toBe(404);
  expect(await upload(new URL("/checkpoints/%", put).href)).toBe(404);
  expect(store.has(execution)).toBe(false);
  expect(await upload(put)).toBe(503);
  expect(await upload(put)).toBe(200);
});

test("an upload that is cut off stores nothing", async () => {
  const { store, execution, put } = start();
  const { hostname, port, pathname, search } = new URL(put);
  const socket = connect(Number(port), hostname);
  defer(() => void socket.destroy());
  const head = `PUT ${pathname}${search} HTTP/1.1\r\nHost: x\r\nContent-Type: application/zstd\r\nContent-Length: 100\r\n\r\n`;
  await new Promise<void>((resolve) => socket.write(`${head}partial`, () => resolve()));
  socket.end();
  socket.destroy();
  const deadline = Date.now() + 5000;
  while (store.requests.length === 0 && Date.now() < deadline) await Bun.sleep(5);
  expect(store.requests).toMatchObject([{ method: "PUT", status: "aborted" }]);
  expect(store.has(execution)).toBe(false);
});

test("a wait finds what is there, what arrives later and the nth item, and has a deadline", async () => {
  const log = new RecordLog<number>();
  const isEven = (item: number) => item % 2 === 0;
  log.append(2);
  expect(await log.waitFor(isEven, "even number")).toBe(2);
  const second = log.waitFor(isEven, "even number", { nth: 2 });
  log.append(3);
  log.append(4);
  expect(await second).toBe(4);
  expect(log.waitFor(isEven, "even number", { nth: 3, timeoutMs: 10 })).rejects.toThrow("no even number number 3 within 10 ms");
});
