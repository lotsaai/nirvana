import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RefusalError, unauthorizedReply, WireViolation } from "@nirvana/wire";
import { HttpClient } from "../src/http-client.ts";
import { newWorkerId, rejection, scratchEvidence, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const ID = "request-1";
const JOBS = '{"items":[],"next":null}';
const result = (value: string, id = `"${ID}"`) => `{"jsonrpc":"2.0","id":${id},"result":${value}}`;
const refusal = (code: number, reason: string, id = `"${ID}"`) =>
  `{"jsonrpc":"2.0","id":${id},"error":{"code":${code},"message":"No.","data":{"reason":"${reason}"}}}`;

/** A client of a server that answers every request with the same bytes. */
function clientOf(body: string, status = 200, contentType = "application/json", token: string | null = "admin-secret") {
  const requests: { path: string; authorization: string | null; body: string }[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname: path } = new URL(request.url);
      requests.push({ path, authorization: request.headers.get("authorization"), body: await request.text() });
      return new Response(body, { status, headers: { "Content-Type": contentType } });
    },
  });
  defer(() => server.stop(true));
  const evidence = scratchEvidence(defer);
  const client = new HttpClient({ url: server.url.href, token, evidence, label: "admin" });
  return { client, evidence, requests };
}

test("a call posts one request with the token, and returns the result", async () => {
  const { client, requests } = clientOf(result(JOBS));
  expect(await client.call("job_list", {}, ID)).toEqual({ items: [], next: null });
  expect(requests).toMatchObject([{ path: "/rpc", authorization: "Bearer admin-secret" }]);
  expect(JSON.parse(requests[0]?.body ?? "")).toEqual({ jsonrpc: "2.0", id: ID, method: "job_list", params: {} });
});

test("both frames are in the trace, without the tokens", async () => {
  const added = `{"worker_id":"${newWorkerId()}","host":"h","token":"worker-secret"}`;
  const { client, evidence } = clientOf(result(added));
  expect(await client.call("worker_add", { host: "admin-secret" }, ID)).toMatchObject({ token: "worker-secret" });
  const trace = readFileSync(join(evidence.dir, "rpc-trace.jsonl"), "utf8");
  expect(trace.trim().split("\n")).toHaveLength(2);
  expect(trace).toContain("worker_add");
  expect(trace).not.toContain("worker-secret");
  expect(trace).not.toContain("admin-secret");
});

test("a refusal rejects a call and is returned by raw", async () => {
  const { client } = clientOf(refusal(-32006, "not_found"), 404);
  const error = await rejection(client.call("job_list", {}, ID));
  expect(error).toBeInstanceOf(RefusalError);
  expect(error).toMatchObject({ refusal: { code: -32006, data: { reason: "not_found" } } });
  const text = `{"jsonrpc":"2.0","id":"${ID}","method":"job_list","params":{}}`;
  expect(await client.raw("job_list", text)).toMatchObject({ kind: "refusal", id: ID, refusal: { code: -32006 } });
});

test("raw sends the text as it is, and accepts the null id of what cannot be read", async () => {
  const { client, requests } = clientOf(refusal(-32700, "bad_request", "null"), 400);
  expect(await client.raw("job_list", "{ not json")).toMatchObject({ kind: "refusal", id: null });
  expect(requests).toMatchObject([{ body: "{ not json" }]);
});

test("a token that is refused before the body is read has a null id", async () => {
  const { text, httpStatus } = unauthorizedReply();
  const { client, requests } = clientOf(text, httpStatus, "application/json; charset=utf-8", null);
  expect(await rejection(client.call("job_list", {}))).toMatchObject({ refusal: { code: -32000 } });
  expect(requests).toMatchObject([{ authorization: null }]);
});

test.each([500, 419, 429, 502, 503, 504])("a transient error can have status %d", async (status) => {
  const { client } = clientOf(refusal(-32603, "transient_error"), status);
  expect(await rejection(client.call("job_list", {}, ID))).toBeInstanceOf(RefusalError);
});

test.each([
  ["another id", result(JOBS, '"other"'), 200],
  ["a number for a string id", result(JOBS, "1"), 200],
  ["a null id for stale_lease", refusal(-32001, "stale_lease", "null"), 409],
  ["a reason of another code", refusal(-32001, "lease_expired"), 409],
  ["an unknown code", refusal(-32099, "bad_request"), 400],
  ["an unknown member in the result", result('{"items":[],"next":null,"total":0}'), 200],
  ["a missing member in the result", result('{"items":[]}'), 200],
  ["a refusal with status 200", refusal(-32006, "not_found"), 200],
  ["a refusal with the status of another code", refusal(-32006, "not_found"), 409],
  ["a result with status 201", result(JOBS), 201],
  ["a body that is not JSON", "oops", 200],
])("%s is a violation", async (_name, body, status) => {
  const { client } = clientOf(body, status);
  expect(await rejection(client.call("job_list", {}, ID))).toBeInstanceOf(WireViolation);
});

test("another content type is a violation", async () => {
  const { client } = clientOf(result(JOBS), 200, "text/plain");
  const error = await rejection(client.call("job_list", {}, ID));
  expect(error).toBeInstanceOf(WireViolation);
  expect(error.message).toContain("content type text/plain");
});

test("healthz accepts exactly the answer of a server that is ready", async () => {
  const ready = clientOf('{"status":"ok"}');
  await ready.client.healthz();
  expect(ready.requests).toMatchObject([{ path: "/healthz" }]);
  await clientOf('{ "status": "ok" }\n').client.healthz();
  expect(await rejection(clientOf('{"status":"ok"}', 503).client.healthz())).toBeInstanceOf(WireViolation);
  for (const body of ['{"status":"ok","x":1}', '{"status":"starting"}', "{}", "null", '["ok"]', '"ok"', "ok", ""]) {
    expect(await rejection(clientOf(body).client.healthz()), body).toBeInstanceOf(WireViolation);
  }
});
