import { describe, expect, test } from "bun:test";
import { JSONRPCErrorException } from "json-rpc-2.0";
import {
  ADMIN_METHODS,
  createWireClient,
  createWirePeer,
  createWireServer,
  ERROR_CODES,
  type ErrorCode,
  FORGE_METHODS,
  type Handlers,
  httpStatus,
  inspectRequest,
  type MethodName,
  notificationText,
  oversizedReply,
  type Params,
  parseResponse,
  parseUpgradeRefusal,
  RefusalError,
  type RequestId,
  type Result,
  refuse,
  refusePrConflict,
  type SentRequest,
  type Transport,
  unauthorizedReply,
  WireViolation,
  WORKER_METHODS,
  type WorkerNotification,
} from "../src/index.ts";
import { calls, job, subscription } from "./samples.ts";

const METHODS: readonly MethodName[] = [...WORKER_METHODS, ...ADMIN_METHODS, ...FORGE_METHODS];

type Answer = <M extends MethodName>(method: M, params: Params<M>, caller: string) => Result<M> | Promise<Result<M>>;

/** All 22 methods, answered by one function. */
const handlers = (answer: Answer): Handlers<MethodName, string> => ({
  worker_subscribe: (params, caller) => answer("worker_subscribe", params, caller),
  worker_unsubscribe: (params, caller) => answer("worker_unsubscribe", params, caller),
  lease_acquire: (params, caller) => answer("lease_acquire", params, caller),
  lease_renew: (params, caller) => answer("lease_renew", params, caller),
  job_started: (params, caller) => answer("job_started", params, caller),
  job_publishing: (params, caller) => answer("job_publishing", params, caller),
  job_finished: (params, caller) => answer("job_finished", params, caller),
  job_create: (params, caller) => answer("job_create", params, caller),
  job_get: (params, caller) => answer("job_get", params, caller),
  job_list: (params, caller) => answer("job_list", params, caller),
  job_cancel: (params, caller) => answer("job_cancel", params, caller),
  job_delete: (params, caller) => answer("job_delete", params, caller),
  question_list: (params, caller) => answer("question_list", params, caller),
  comment_list: (params, caller) => answer("comment_list", params, caller),
  question_reply: (params, caller) => answer("question_reply", params, caller),
  reply_resume: (params, caller) => answer("reply_resume", params, caller),
  worker_add: (params, caller) => answer("worker_add", params, caller),
  worker_list: (params, caller) => answer("worker_list", params, caller),
  forge_find_pr: (params, caller) => answer("forge_find_pr", params, caller),
  forge_read_pr: (params, caller) => answer("forge_read_pr", params, caller),
  forge_create_pr: (params, caller) => answer("forge_create_pr", params, caller),
  forge_update_pr: (params, caller) => answer("forge_update_pr", params, caller),
});

const answering = createWireServer(handlers((method) => calls[method].result));
const failing = (error: Error) =>
  createWireServer(
    handlers(() => {
      throw error;
    }),
  );
const clientOf = (server: typeof answering) => createWireClient<MethodName>(async (text) => (await server.receive(text, "test")).text);

/** A peer whose frames the test answers itself. */
function connect() {
  const sent: string[] = [];
  const notified: WorkerNotification[] = [];
  const peer = createWirePeer<MethodName>({
    send: (text) => sent.push(text),
    onNotification: (notification) => notified.push(notification),
  });
  return { peer, sent, notified };
}

const deletion = (id: string) => `{"jsonrpc":"2.0","id":${id},"method":"job_delete","params":{"job_id":"${job}"}}`;
const result = (id: string, value = "{}") => `{"jsonrpc":"2.0","id":${id},"result":${value}}`;
const refusal = (id: string, code: number, reason: string) =>
  `{"jsonrpc":"2.0","id":${id},"error":{"code":${code},"message":"no","data":{"reason":"${reason}"}}}`;
const refusalOf = (id: RequestId | null, code: ErrorCode, reason: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message: expect.any(String), data: { reason } },
});

describe.each([...METHODS])("%s", (method) => {
  test("params and result pass a server and an HTTP client", async () => {
    const seen: object[] = [];
    const server = createWireServer(
      handlers((name, params, caller) => {
        seen.push({ name, params, caller });
        return calls[name].result;
      }),
    );
    expect(await clientOf(server).call(method, calls[method].params)).toEqual(calls[method].result);
    expect(seen).toEqual([{ name: method, params: calls[method].params, caller: "test" }]);
  });

  test("params and result pass a server and a WebSocket peer", async () => {
    const { peer, sent } = connect();
    const called = peer.call(method, calls[method].params, 7);
    expect(sent).toHaveLength(1);
    const reply = await answering.receive(sent.join(), "test");
    expect(reply.httpStatus).toBe(200);
    await peer.receive(reply.text);
    expect(await called).toEqual(calls[method].result);
  });

  test("params that break the schema are refused with the id, and do not reach the handler", async () => {
    const server = failing(new Error("must not be called"));
    for (const params of ['"params":{"extra":1}', '"params":[]', '"params":null', '"params":5', undefined]) {
      const members = ['"jsonrpc":"2.0"', '"id":"a"', `"method":"${method}"`, ...(params ? [params] : [])];
      const reply = await server.receive(`{${members.join()}}`, "test");
      expect(JSON.parse(reply.text)).toEqual(refusalOf("a", -32602, "bad_request"));
      expect(reply.httpStatus).toBe(400);
    }
  });

  test.each(["null", '{"extra":1}', "[]"])("the result %s is neither sent nor received", async (json) => {
    const server = createWireServer(handlers(() => JSON.parse(json)));
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: calls[method].params });
    await expect(server.receive(request, "test")).rejects.toBeInstanceOf(WireViolation);

    const client = createWireClient<MethodName>(() => Promise.resolve(result("1", json)));
    await expect(client.call(method, calls[method].params, 1)).rejects.toBeInstanceOf(WireViolation);
    const { peer } = connect();
    const called = peer.call(method, calls[method].params, 1);
    await expect(peer.receive(result("1", json))).rejects.toBeInstanceOf(WireViolation);
    await expect(called).rejects.toBeInstanceOf(WireViolation);
  });
});

describe("errors", () => {
  // docs/design/wire-v0.md, 2.3.
  const table = [
    [-32700, "bad_request", 400],
    [-32600, "bad_request", 400],
    [-32602, "bad_request", 400],
    [-32601, "unknown_method", 404],
    [-32000, "unauthorized", 401],
    [-32001, "stale_lease", 409],
    [-32002, "lease_expired", 409],
    [-32003, "not_connected", 412],
    [-32004, "bad_terminal", 409],
    [-32005, "no_such_execution", 404],
    [-32006, "not_found", 404],
    [-32009, "already_answered", 409],
    [-32010, "not_resumable", 409],
    [-32011, "cannot_delete_claimed", 409],
    [-32020, "already_open", 409],
    [-32021, "closed", 409],
    [-32603, "transient_error", 500],
  ] as const;

  test("the tests cover the catalog", () => {
    expect([...table.map(([code]) => code), -32008].sort()).toEqual([...ERROR_CODES].sort());
  });

  test.each(table)("%i is %s, HTTP %i, from the handler to the caller", async (code, reason, status) => {
    const error = refuse(code, "No.");
    expect(error).toBeInstanceOf(RefusalError);
    expect(error).toBeInstanceOf(JSONRPCErrorException);
    expect(error.message).toBe("No.");
    expect(httpStatus(code)).toBe(status);

    const reply = await failing(error).receive(deletion("1"), "test");
    expect(reply.httpStatus).toBe(status);
    expect(JSON.parse(reply.text)).toEqual({ jsonrpc: "2.0", id: 1, error: { code, message: "No.", data: { reason } } });

    const caught = await clientOf(failing(error))
      .call("job_delete", { job_id: job })
      .catch((thrown) => thrown);
    expect(caught).toBeInstanceOf(RefusalError);
    expect(caught.refusal).toEqual({ code, message: "No.", data: { reason } });
  });

  test("-32008 is pr_conflict, HTTP 409, and names the job", async () => {
    const error = refusePrConflict(job, "No.");
    const data = { reason: "pr_conflict", conflict_job_id: job };
    const reply = await failing(error).receive(deletion("1"), "test");
    expect(reply.httpStatus).toBe(409);
    expect(JSON.parse(reply.text).error).toEqual({ code: -32008, message: "No.", data });
    await expect(clientOf(failing(error)).call("job_delete", { job_id: job })).rejects.toMatchObject({ refusal: { data } });
  });

  const receive = (error: string) =>
    parseResponse("job_delete", `{"jsonrpc":"2.0","id":1,"error":${error}}`, { kind: "well_formed", id: 1 }, "http");

  test.each([...ERROR_CODES])("%i with the reason of another code, or without data, is a violation", (code) => {
    const other = code === -32002 ? "stale_lease" : "lease_expired";
    expect(() => receive(`{"code":${code},"message":"no","data":{"reason":"${other}"}}`)).toThrow(WireViolation);
    expect(() => receive(`{"code":${code},"message":"no"}`)).toThrow(WireViolation);
    expect(() => receive(`{"code":${code},"message":"no","data":null}`)).toThrow(WireViolation);
  });

  test.each([
    '{"code":-32007,"message":"no","data":{"reason":"not_found"}}',
    '{"code":0,"message":"no","data":{"reason":"transient_error"}}',
    '{"code":"-32006","message":"no","data":{"reason":"not_found"}}',
    '{"code":-32008,"message":"no","data":{"reason":"pr_conflict"}}',
    `{"code":-32006,"message":"no","data":{"reason":"not_found","conflict_job_id":"${job}"}}`,
    '{"code":-32006,"message":"no","data":{"reason":"not_found"},"extra":1}',
    '{"code":-32006,"data":{"reason":"not_found"}}',
    '{"code":-32006,"message":null,"data":{"reason":"not_found"}}',
    "null",
    "{}",
  ])("the error %s is a violation", (error) => {
    expect(() => receive(error)).toThrow(WireViolation);
  });
});

describe("requests", () => {
  const ids = ['"a"', '"1"', "0", "-1", "9007199254740991", "-9007199254740991"];
  test.each(ids)("the id %s is echoed with its value and type", async (id) => {
    expect(inspectRequest(deletion(id))).toEqual({ kind: "well_formed", id: JSON.parse(id) });
    expect((await answering.receive(deletion(id), "test")).text).toBe(result(id));
    const { text } = await failing(refuse(-32006, "no")).receive(deletion(id), "test");
    expect(text).toBe(refusal(id, -32006, "not_found"));
  });

  test.each(['""', "null", "1.5", "9007199254740992", "-9007199254740992", "true", "{}", "[]"])("the id %s is refused", async (id) => {
    expect(inspectRequest(deletion(id))).toEqual({ kind: "malformed", id: null });
    const reply = await answering.receive(deletion(id), "test");
    expect(JSON.parse(reply.text)).toEqual(refusalOf(null, -32600, "bad_request"));
    expect(reply.httpStatus).toBe(400);
  });

  test.each([
    ["no id", `{"jsonrpc":"2.0","method":"job_delete","params":{"job_id":"${job}"}}`],
    ["a batch", `[${deletion("1")}]`],
    ["an empty batch", "[]"],
    ["null", "null"],
    ["zero", "0"],
    ["false", "false"],
    ["an empty string", '""'],
    ["an empty object", "{}"],
  ])("%s is refused as one invalid request without an id", async (_name, text) => {
    expect(inspectRequest(text)).toEqual({ kind: "malformed", id: null });
    const reply = await answering.receive(text, "test");
    expect(JSON.parse(reply.text)).toEqual(refusalOf(null, -32600, "bad_request"));
  });

  test.each(["", "{", deletion("1").slice(0, -1)])("%p is refused as a parse error", async (text) => {
    expect(inspectRequest(text)).toEqual({ kind: "malformed", id: null });
    const reply = await answering.receive(text, "test");
    expect(JSON.parse(reply.text)).toEqual(refusalOf(null, -32700, "bad_request"));
    expect(reply.httpStatus).toBe(400);
  });

  test.each([
    '{"id":5,"method":"job_delete","params":{}}',
    '{"jsonrpc":"1.0","id":5,"method":"job_delete","params":{}}',
    '{"jsonrpc":2.0,"id":5,"method":"job_delete","params":{}}',
    '{"jsonrpc":"2.0","id":5,"method":5,"params":{}}',
    '{"jsonrpc":"2.0","id":5,"params":{}}',
    '{"jsonrpc":"2.0","id":5,"method":"job_delete","params":{},"extra":1}',
    '{"jsonrpc":"2.0","id":5,"method":"job_delete","result":{}}',
  ])("the envelope %s is refused with its id", async (text) => {
    expect(inspectRequest(text)).toEqual({ kind: "malformed", id: 5 });
    expect(JSON.parse((await answering.receive(text, "test")).text)).toEqual(refusalOf(5, -32600, "bad_request"));
  });

  test("a method that is not known, or not served, is refused before its params are read", async () => {
    const server = createWireServer({ job_delete: () => ({}) });
    for (const method of ["job_get", "nope", "constructor", ""]) {
      const reply = await server.receive(`{"jsonrpc":"2.0","id":5,"method":"${method}","params":5}`, undefined);
      expect(JSON.parse(reply.text)).toEqual(refusalOf(5, -32601, "unknown_method"));
      expect(reply.httpStatus).toBe(404);
    }
  });

  test("a method that the caller may not use is refused before its params are read", async () => {
    const server = createWireServer({ job_delete: () => ({}) }, WORKER_METHODS);
    const reply = await server.receive('{"jsonrpc":"2.0","id":5,"method":"lease_renew","params":5}', undefined);
    expect(JSON.parse(reply.text)).toEqual(refusalOf(5, -32000, "unauthorized"));
    expect(reply.httpStatus).toBe(401);
  });

  test("a request that is too large is refused with the id that could be read", () => {
    for (const [text, id] of [
      [deletion("5"), 5],
      ["{", null],
      [null, null],
    ] as const) {
      const reply = oversizedReply(text);
      expect(JSON.parse(reply.text)).toEqual({ ...refusalOf(id, -32602, "bad_request") });
      expect(reply.httpStatus).toBe(400);
    }
  });

  test("what a handler throws beside a refusal is a transient error, and its text stays here", async () => {
    for (const error of [new Error("hidden"), new WireViolation("hidden")]) {
      const reply = await failing(error).receive(deletion("1"), "test");
      expect(JSON.parse(reply.text)).toEqual(refusalOf(1, -32603, "transient_error"));
      expect(reply.httpStatus).toBe(500);
      expect(reply.text).not.toContain("hidden");
    }
  });
});

describe("responses", () => {
  const read = (text: string, sent: SentRequest, transport: Transport) => parseResponse("job_delete", text, sent, transport);
  const one: SentRequest = { kind: "well_formed", id: 1 };
  const nameless: SentRequest = { kind: "malformed", id: null };
  const named: SentRequest = { kind: "malformed", id: 1 };

  test("a response has the id of its request, value and type", () => {
    expect(read(result("1"), one, "http")).toEqual({ kind: "result", id: 1, result: {} });
    for (const id of ['"1"', "2", "null", '""', "1.5"]) expect(() => read(result(id), one, "http"), id).toThrow(WireViolation);
    for (const id of ['"1"', "2"]) {
      expect(() => read(refusal(id, -32006, "not_found"), one, "http"), id).toThrow(WireViolation);
    }
  });

  test("only a request beyond the size limit can be too large, and be refused as such without its id", () => {
    const limit = 8 * 1024 ** 2;
    const request = (bytes: number, fill = "x") => {
      const [head, tail] = ['{"jsonrpc":"2.0","id":1,"method":"job_delete","params":{"pad":"', '"}}'];
      return `${head}${fill.repeat((bytes - head.length - tail.length) / Buffer.byteLength(fill))}${tail}`;
    };
    const tooLarge = refusal("null", -32602, "bad_request");
    // The limit counts bytes, and not characters.
    for (const text of [request(limit + 1), request(limit + 2, "é")]) {
      const sent = inspectRequest(text);
      expect(read(tooLarge, sent, "http")).toMatchObject({ kind: "refusal", id: null });
      expect(read(refusal("1", -32602, "bad_request"), sent, "http")).toMatchObject({ kind: "refusal", id: 1 });
      // A socket frame is read to its end, and other refusals and results come after the id is known.
      expect(() => read(tooLarge, sent, "websocket")).toThrow(WireViolation);
      expect(() => read(refusal("null", -32006, "not_found"), sent, "http")).toThrow(WireViolation);
      expect(() => read(result("null"), sent, "http")).toThrow(WireViolation);
    }
    const unreadable = inspectRequest(`{${"x".repeat(limit)}`);
    for (const transport of ["http", "websocket"] as const) {
      expect(read(tooLarge, unreadable, transport)).toMatchObject({ kind: "refusal", id: null });
      for (const text of [request(limit), deletion("1"), "{", `{${"x".repeat(limit - 1)}`]) {
        expect(() => read(tooLarge, inspectRequest(text), transport)).toThrow(WireViolation);
      }
    }
  });

  test("a refused upgrade is unauthorized without an id, or not JSON-RPC at all", () => {
    expect(parseUpgradeRefusal(unauthorizedReply().text)).toMatchObject({ code: -32000, data: { reason: "unauthorized" } });
    for (const body of ["", "busy", "<html>", "null", "[]", '{"error":"busy"}']) expect(parseUpgradeRefusal(body), body).toBeNull();
    for (const body of [
      refusal("1", -32000, "unauthorized"),
      refusal("null", -32603, "transient_error"),
      refusal("null", -32000, "not_found"),
      result("null"),
      '{"jsonrpc":"2.0"}',
      unauthorizedReply().text.replace('"2.0"', '"1.0"'),
      unauthorizedReply().text.replace("{", '{"extra":1,'),
    ]) {
      expect(() => parseUpgradeRefusal(body), body).toThrow(WireViolation);
    }
  });

  test("an unauthorized HTTP request is answered without an id", () => {
    const reply = unauthorizedReply();
    expect(reply.httpStatus).toBe(401);
    expect(read(reply.text, one, "http")).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32000 } });
    expect(() => read(reply.text, one, "websocket")).toThrow(WireViolation);
    expect(() => read(reply.text, nameless, "websocket")).toThrow(WireViolation);
  });

  test.each(["http", "websocket"] as const)("over %s, only what cannot be read is refused without an id", (transport) => {
    for (const code of [-32700, -32600]) {
      const text = refusal("null", code, "bad_request");
      expect(read(text, nameless, transport)).toMatchObject({ id: null, refusal: { code } });
      expect(read(text, named, transport)).toMatchObject({ id: null, refusal: { code } });
      expect(() => read(text, one, transport)).toThrow(WireViolation);
    }
    for (const code of ERROR_CODES) {
      if (code === -32700 || code === -32600 || code === -32000 || code === -32008) continue;
      const text = refusal("null", code, refuse(code).refusal.data.reason);
      for (const sent of [one, nameless, named]) expect(() => read(text, sent, transport), text).toThrow(WireViolation);
    }
  });

  test("a malformed request may be refused with its id, and never gets a result", () => {
    expect(read(refusal("1", -32600, "bad_request"), named, "http")).toMatchObject({ id: 1, refusal: { code: -32600 } });
    expect(() => read(refusal("2", -32600, "bad_request"), named, "http")).toThrow(WireViolation);
    expect(() => read(refusal("1", -32600, "bad_request"), nameless, "http")).toThrow(WireViolation);
    expect(() => read(result("1"), named, "http")).toThrow(WireViolation);
  });

  test.each([
    `[${result("1")}]`,
    "",
    "null",
    '{"jsonrpc":"2.0","id":1}',
    '{"id":1,"result":{}}',
    '{"jsonrpc":"2.0","result":{}}',
    '{"jsonrpc":"2.0","id":1,"result":{},"extra":1}',
    '{"jsonrpc":"2.0","id":1,"result":{},"error":null}',
    '{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-32006,"message":"no","data":{"reason":"not_found"}}}',
    '{"jsonrpc":"2.0","method":"worker_notification","params":{"subscription":"s","result":{"type":"cancel"}}}',
  ])("%s is not a response", (text) => {
    expect(() => read(text, one, "http")).toThrow(WireViolation);
  });
});

describe("HTTP client", () => {
  test("the error of the transport arrives unchanged", async () => {
    const error = new TypeError("connection refused");
    const client = createWireClient<MethodName>(() => Promise.reject(error));
    expect(await client.call("job_delete", { job_id: job }).catch((thrown) => thrown)).toBe(error);
    expect(await client.raw("job_delete", "{").catch((thrown) => thrown)).toBe(error);
  });

  test("raw sends the text as it is, and a refusal is its answer", async () => {
    const posted: string[] = [];
    const client = createWireClient<MethodName>(async (text) => {
      posted.push(text);
      return (await answering.receive(text, "test")).text;
    });
    const spaced = deletion("3").replaceAll(",", " , ");
    expect(await client.raw("job_delete", spaced)).toEqual({ kind: "result", id: 3, result: {} });
    expect(await client.raw("job_delete", "{")).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32700 } });
    expect(await client.raw("job_delete", '{"id":4}')).toMatchObject({ kind: "refusal", id: 4, refusal: { code: -32600 } });
    expect(posted).toEqual([spaced, "{", '{"id":4}']);
  });

  test("requests with the same id are answered each by its own POST", async () => {
    const older = Promise.withResolvers<string>();
    const newer = Promise.withResolvers<string>();
    const posts = [older, newer].values();
    const client = createWireClient<MethodName>(() => posts.next().value?.promise ?? Promise.reject(new Error("a third request")));
    const first = client.call("job_cancel", { job_id: job }, 1);
    const second = client.call("job_cancel", { job_id: job }, 1);
    newer.resolve(result("1", `{"job_id":"${job}","status":"cancelled"}`));
    older.resolve(result("1", `{"job_id":"${job}","status":"cancelling"}`));
    expect(await first).toEqual({ job_id: job, status: "cancelling" });
    expect(await second).toEqual({ job_id: job, status: "cancelled" });
  });

  test("params or an id that the contract refuses are not sent", async () => {
    const client = createWireClient<MethodName>(() => Promise.reject(new Error("must not be sent")));
    await expect(client.call("job_list", { limit: 0 })).rejects.toBeInstanceOf(WireViolation);
    for (const id of ["", 1.5, 2 ** 53, Number.NaN]) {
      await expect(client.call("job_list", {}, id)).rejects.toBeInstanceOf(WireViolation);
    }
  });
});

describe("WebSocket peer", () => {
  test("responses out of order reach their own callers", async () => {
    const { peer } = connect();
    const text = peer.call("job_cancel", { job_id: job }, "1");
    const number = peer.call("job_cancel", { job_id: job }, 1);
    const refused = peer.call("job_delete", { job_id: job }, 0);
    await peer.receive(refusal("0", -32006, "not_found"));
    await peer.receive(result("1", `{"job_id":"${job}","status":"cancelled"}`));
    await peer.receive(result('"1"', `{"job_id":"${job}","status":"cancelling"}`));
    expect(await number).toEqual({ job_id: job, status: "cancelled" });
    expect(await text).toEqual({ job_id: job, status: "cancelling" });
    await expect(refused).rejects.toMatchObject({ refusal: { code: -32006 } });
  });

  test("a response that no request waits for is a violation", async () => {
    const { peer } = connect();
    const called = peer.call("job_delete", { job_id: job }, 1);
    for (const id of ["2", '"1"', "null"]) await expect(peer.receive(result(id))).rejects.toBeInstanceOf(WireViolation);
    await expect(peer.receive(refusal("null", -32600, "bad_request"))).rejects.toBeInstanceOf(WireViolation);
    await expect(peer.receive(refusal("null", -32000, "unauthorized"))).rejects.toBeInstanceOf(WireViolation);
    await peer.receive(result("1"));
    expect(await called).toEqual({});
    await expect(peer.receive(result("1"))).rejects.toBeInstanceOf(WireViolation);
  });

  test.each([
    ["{", "[]"],
    ["{", '{"id":2}'],
    ['{"id":1}', "{"],
    ['{"id":1}', '{"id":2}'],
  ])("while the malformed request %s has no answer, %s is not sent", async (text, other) => {
    const { peer, sent } = connect();
    const wellFormed = peer.call("job_delete", { job_id: job }, 3);
    const first = peer.raw("job_delete", text);
    const second = peer.raw("job_delete", other).catch((thrown) => thrown);
    expect(sent.slice(1)).toEqual([text]);
    expect(await second).toBeInstanceOf(WireViolation);

    await peer.receive(refusal("null", -32700, "bad_request"));
    expect(await first).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32700 } });
    const third = peer.raw("job_delete", other);
    await peer.receive(refusal("null", -32600, "bad_request"));
    expect(await third).toMatchObject({ kind: "refusal", id: null, refusal: { code: -32600 } });
    await peer.receive(result("3"));
    expect(await wellFormed).toEqual({});
  });

  test("notifications reach the callback in order", async () => {
    const { peer, notified } = connect();
    const available = { subscription, result: { type: "job_available" } } as const;
    const cancel = { subscription, result: { type: "cancel" } } as const;
    expect(JSON.parse(notificationText(cancel))).toEqual({ jsonrpc: "2.0", method: "worker_notification", params: cancel });
    await peer.receive(notificationText(available));
    await peer.receive(notificationText(cancel));
    expect(notified).toEqual([available, cancel]);
  });

  test("what the notification callback throws is not lost", async () => {
    const error = new Error("callback");
    const peer = createWirePeer<MethodName>({
      send: () => {},
      onNotification: () => {
        throw error;
      },
    });
    const received = peer.receive(notificationText({ subscription, result: { type: "cancel" } }));
    expect(await received.catch((thrown) => thrown)).toBe(error);
  });

  test.each([
    '{"jsonrpc":"2.0","id":1,"method":"worker_notification","params":{"subscription":"s","result":{"type":"cancel"}}}',
    '{"jsonrpc":"2.0","id":null,"method":"worker_notification","params":{"subscription":"s","result":{"type":"cancel"}}}',
    '{"jsonrpc":"2.0","method":"job_available","params":{"subscription":"s","result":{"type":"cancel"}}}',
    '{"jsonrpc":"2.0","method":"worker_notification"}',
    '{"jsonrpc":"2.0","method":"worker_notification","params":{"subscription":"","result":{"type":"cancel"}}}',
    '{"jsonrpc":"2.0","method":"worker_notification","params":{"subscription":"s","result":{"type":"steer"}}}',
    '{"jsonrpc":"2.0","method":"worker_notification","params":{"subscription":"s","result":{"type":"cancel"},"extra":1}}',
    '[{"jsonrpc":"2.0","method":"worker_notification","params":{"subscription":"s","result":{"type":"cancel"}}}]',
    '{"jsonrpc":"2.0","id":1,"result":{},"error":{"code":-32006,"message":"no","data":{"reason":"not_found"}}}',
    "not json",
  ])("the frame %s is a violation", async (frame) => {
    const { peer, notified } = connect();
    const called = peer.call("job_delete", { job_id: job }, 1);
    await expect(peer.receive(frame)).rejects.toBeInstanceOf(WireViolation);
    expect(notified).toEqual([]);
    peer.fail(new Error("closed"));
    await expect(called).rejects.toThrow("closed");
  });

  test("fail rejects every pending call with that error, and the peer then has none", async () => {
    const { peer } = connect();
    const pending = [
      peer.call("job_delete", { job_id: job }, 1),
      peer.call("job_list", {}),
      peer.raw("job_delete", "{"),
      peer.raw("job_delete", deletion("2")),
    ];
    const error = new Error("socket closed");
    peer.fail(error);
    for (const call of pending) expect(await call.catch((thrown) => thrown)).toBe(error);
    await expect(peer.receive(result("1"))).rejects.toBeInstanceOf(WireViolation);
  });

  test("an error of the socket arrives unchanged, and its request is not pending", async () => {
    const error = new Error("not open");
    const peer = createWirePeer<MethodName>({
      send: () => {
        throw error;
      },
      onNotification: () => {},
    });
    expect(await peer.call("job_delete", { job_id: job }, 1).catch((thrown) => thrown)).toBe(error);
    await expect(peer.receive(result("1"))).rejects.toBeInstanceOf(WireViolation);
  });

  test("an id can be used again after a result, a refusal, a violation and a failure", async () => {
    const { peer } = connect();
    const send = () => peer.call("job_delete", { job_id: job }, 1);
    const answered = send();
    await peer.receive(result("1"));
    expect(await answered).toEqual({});

    const refused = send();
    await peer.receive(refusal("1", -32006, "not_found"));
    await expect(refused).rejects.toBeInstanceOf(RefusalError);

    const violated = send();
    const violation = await peer.receive(result("1", "null")).catch((thrown) => thrown);
    expect(violation).toBeInstanceOf(WireViolation);
    expect(await violated.catch((thrown) => thrown)).toBe(violation);

    const failed = send();
    const error = new Error("closed");
    peer.fail(error);
    expect(await failed.catch((thrown) => thrown)).toBe(error);

    const last = send();
    await peer.receive(result("1"));
    expect(await last).toEqual({});
  });

  test("an id that is still pending is not sent again", async () => {
    const { peer, sent } = connect();
    const first = peer.call("job_delete", { job_id: job }, 1);
    await expect(peer.call("job_delete", { job_id: job }, 1)).rejects.toBeInstanceOf(WireViolation);
    expect(sent).toHaveLength(1);
    await peer.receive(result("1"));
    expect(await first).toEqual({});
  });

  test("a notification that the schema refuses is not made", () => {
    expect(() => notificationText(JSON.parse('{"subscription":"","result":{"type":"cancel"}}'))).toThrow(WireViolation);
  });
});
