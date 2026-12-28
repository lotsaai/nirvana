import { expect, test } from "bun:test";
import { RefusalError, unauthorizedReply, WireViolation } from "@nirvana/wire";
import { SocketClient, SocketClosed, UpgradeRefused, VIOLATION_CLOSE_CODE } from "../src/socket-client.ts";
import { rejection, scratchEvidence, TAGS, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const SUBSCRIBE = { version: "1", capacity: 1, tags: TAGS };
const ACQUIRED = '{"lease_ttl":30,"notify_interval":5,"leases":[]}';
const ACQUIRE = { tags: TAGS, capacity: 1, slots: 1, execution_ids: [] };

type Reply = (id: string, method: string) => readonly (string | Buffer)[];

const result = (id: string, value: string) => `{"jsonrpc":"2.0","id":${id},"result":${value}}`;
const refusal = (id: string, code: number, reason: string) =>
  `{"jsonrpc":"2.0","id":${id},"error":{"code":${code},"message":"No.","data":{"reason":"${reason}"}}}`;
const notification = (subscription: string) =>
  `{"jsonrpc":"2.0","method":"worker_notification","params":{"subscription":"${subscription}","result":{"type":"cancel"}}}`;

/** A client of a server that answers each request with literal frames. `id` is the JSON text of the request id. */
async function connect(reply: Reply, callTimeoutMs = 2000) {
  const closes: number[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request, self) => (self.upgrade(request) ? undefined : new Response(null, { status: 426 })),
    websocket: {
      message(socket, message) {
        const [, id = ""] = /"id":("[^"]*"|\d+)/u.exec(String(message)) ?? [];
        const [, method = ""] = /"method":"([^"]*)"/u.exec(String(message)) ?? [];
        for (const frame of reply(id, method)) socket.send(frame);
      },
      close: (_socket, code) => void closes.push(code),
    },
  });
  defer(() => server.stop(true));
  const evidence = scratchEvidence(defer);
  const client = await SocketClient.open({ url: server.url.href, token: "t0ken", evidence, label: "w", callTimeoutMs });
  defer(() => client.close());
  return { client, closes, server };
}

test("calls, a subscription and the notifications that follow it at once", async () => {
  const { client } = await connect((id, method) =>
    method === "worker_subscribe" ? [result(id, '"s1"'), notification("s1"), notification("s1")] : [result(id, ACQUIRED)],
  );
  expect(client.subscription).toBeNull();
  await client.call("worker_subscribe", SUBSCRIBE);
  expect(String(client.subscription)).toBe("s1");
  expect(await client.waitForNotification("cancel", { nth: 2 })).toMatchObject({ result: { type: "cancel" } });
  expect(client.notifications).toHaveLength(2);
  expect(await client.call("lease_acquire", ACQUIRE, 7)).toMatchObject({ leases: [] });
  await rejection(client.waitForNotification("job_available", { timeoutMs: 10 }));
});

test("a subscription ends only when worker_unsubscribe returns true", async () => {
  const answers = [
    (id: string) => result(id, "false"),
    (id: string) => refusal(id, -32603, "transient_error"),
    (id: string) => result(id, "true"),
  ];
  const { client } = await connect((id, method) => (method === "worker_subscribe" ? [result(id, '"s1"')] : [answers.shift()?.(id) ?? ""]));
  const subscription = await client.call("worker_subscribe", SUBSCRIBE);
  expect(await client.call("worker_unsubscribe", { subscription })).toBe(false);
  expect(client.subscription).toBe(subscription);
  expect(await rejection(client.call("worker_unsubscribe", { subscription }))).toBeInstanceOf(RefusalError);
  expect(client.subscription).toBe(subscription);
  expect(await client.call("worker_unsubscribe", { subscription })).toBe(true);
  expect(client.subscription).toBeNull();
});

test("raw returns a refusal, and the client goes on", async () => {
  const { client } = await connect((id) => [id === "" ? refusal("null", -32700, "bad_request") : refusal(id, -32003, "not_connected")]);
  expect(await client.raw("lease_acquire", "{")).toMatchObject({ kind: "refusal", id: null });
  expect(await rejection(client.call("lease_acquire", ACQUIRE))).toMatchObject({ refusal: { code: -32003 } });
});

const violations: [string, Reply][] = [
  ["another id", () => [result('"other"', ACQUIRED)]],
  ["a string for a number id", () => [result('"7"', ACQUIRED)]],
  ["a null id for stale_lease", () => [refusal("null", -32001, "stale_lease")]],
  ["a null id for unauthorized", () => [refusal("null", -32000, "unauthorized")]],
  ["a reason of another code", (id) => [refusal(id, -32001, "lease_expired")]],
  ["an unknown member in the result", (id) => [result(id, '{"lease_ttl":30,"notify_interval":5,"leases":[],"x":1}')]],
  ["a frame that is not JSON", () => ["oops"]],
  ["a binary frame", (id) => [Buffer.from(result(id, ACQUIRED))]],
  ["a notification without a subscription", () => [notification("s1")]],
  ["a request", () => ['{"jsonrpc":"2.0","id":1,"method":"lease_acquire","params":{}}']],
];

test.each(violations)("%s ends the client", async (_name, reply) => {
  const { client, closes } = await connect((id, method) => (method === "lease_acquire" ? reply(id, method) : []));
  const other = rejection(client.call("lease_renew", { lease_ids: [] }).catch((error) => Promise.reject(error)));
  const error = await rejection(client.call("lease_acquire", ACQUIRE, 7));
  expect(error).toBeInstanceOf(WireViolation);
  expect(await other).toBeInstanceOf(WireViolation);
  expect(await rejection(client.call("lease_acquire", ACQUIRE))).toBeInstanceOf(WireViolation);
  expect(await rejection(client.waitForNotification("cancel"))).toBeInstanceOf(WireViolation);
  await client.closed;
  expect(closes).toEqual([VIOLATION_CLOSE_CODE]);
});

test("a notification for another subscription ends the client", async () => {
  const { client } = await connect((id) => [result(id, '"s1"'), notification("s2")]);
  await client.call("worker_subscribe", SUBSCRIBE);
  await client.closed;
  const error = await rejection(client.call("lease_acquire", ACQUIRE));
  expect(error).toBeInstanceOf(WireViolation);
  expect(error.message).toContain("not the active subscription");
});

test("a call without an answer has a deadline", async () => {
  const { client } = await connect(() => [], 20);
  const error = await rejection(client.call("lease_acquire", ACQUIRE));
  expect(error.message).toBe("no response to lease_acquire within 20 ms");
});

test("a close rejects the pending calls with its code", async () => {
  const { client, server } = await connect(() => []);
  const pending = rejection(client.call("lease_acquire", ACQUIRE));
  await server.stop(true);
  expect(await pending).toBeInstanceOf(SocketClosed);
  expect(await client.closed).toMatchObject({ code: expect.any(Number) });
});

/** Opens a client on a server that answers the first request with this response, and any other with status 418. */
async function refusedWith(body: string, status: number) {
  const paths: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: ({ url }) => {
      paths.push(new URL(url).pathname);
      return paths.length === 1 ? new Response(body, { status }) : new Response("asked again", { status: 418 });
    },
  });
  defer(() => server.stop(true));
  const evidence = scratchEvidence(defer);
  const error = await rejection(SocketClient.open({ url: server.url.href, token: "t0ken", evidence, label: "w" }));
  return { error, paths, trace: await Bun.file(`${evidence.dir}/rpc-trace.jsonl`).text() };
}

const refusedUpgrades = [
  ["unauthorized", 401, unauthorizedReply().text, { code: -32000, data: { reason: "unauthorized" } }],
  ["plain text", 503, "busy", null],
  ["JSON of something else", 502, '{"error":"busy"}', null],
  ["no body", 404, "", null],
  ["a success that is no upgrade", 200, "hello", null],
] as const;

test.each(refusedUpgrades)("a refused upgrade with %s is one request, and gives its response", async (_name, status, body, expected) => {
  const { error, paths, trace } = await refusedWith(body, status);
  expect(paths).toEqual(["/rpc"]);
  expect(error).toBeInstanceOf(UpgradeRefused);
  expect(error).toMatchObject({ status, body, refusal: expected });
  expect(
    trace
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line)),
  ).toMatchObject([{ direction: "received", transport: "http", frame: body }]);
});

test.each([
  ["unauthorized with another status", 403, unauthorizedReply().text],
  ["unauthorized with a transient status", 503, unauthorizedReply().text],
  ["another refusal with 401", 401, refusal("null", -32603, "transient_error")],
  ["a transient error", 503, refusal("null", -32603, "transient_error")],
  ["plain text with 401", 401, "no"],
  ["no body with 401", 401, ""],
  ["a reason of another code", 401, refusal("null", -32000, "not_found")],
  ["an id that no request has", 401, refusal("7", -32000, "unauthorized")],
  ["a result", 200, result("null", '"s1"')],
] as const)("a refused upgrade with %s is a violation", async (_name, status, body) => {
  const { error, paths } = await refusedWith(body, status);
  expect(paths).toEqual(["/rpc"]);
  expect(error).toBeInstanceOf(WireViolation);
});

test("the trace of a refused upgrade has no token, and neither has the error message", async () => {
  const { error, trace } = await refusedWith("no entry for t0ken", 503);
  expect(trace).toContain("no entry for [redacted]");
  expect(trace).not.toContain("t0ken");
  expect(error.message).not.toContain("t0ken");
});

test("an upgrade that nothing answers is a closed socket", async () => {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(null) });
  const url = server.url.href;
  await server.stop(true);
  const evidence = scratchEvidence(defer);
  expect(await rejection(SocketClient.open({ url, token: null, evidence, label: "w" }))).toBeInstanceOf(SocketClosed);
});
