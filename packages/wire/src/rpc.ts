import {
  createJSONRPCErrorResponse,
  createJSONRPCNotification,
  createJSONRPCRequest,
  JSONRPCClient,
  type JSONRPCErrorResponse,
  type JSONRPCRequest,
  type JSONRPCResponse,
  JSONRPCServer,
  JSONRPCServerAndClient,
  type JSONRPCSuccessResponse,
} from "json-rpc-2.0";
import { checkRefusal, httpStatus, RefusalError, refuse } from "./errors.ts";
import { METHOD_NAMES, methods } from "./methods.ts";
import type {
  ErrorCode,
  MethodName,
  Params,
  Refusal,
  RequestId,
  Result,
  SentRequest,
  Transport,
  WireResponse,
  WorkerNotification,
} from "./rpc-types.ts";
import { compile, explain, refTo, WireViolation } from "./validators.ts";

// The library accepts any number and any string as an id, members that it does not know, and a response that has both
// a result and an error. These rules are what Nirvana adds (docs/design/wire-v0.md, 2.1 and 2.2).
const REQUEST_ID = {
  anyOf: [
    { type: "string", minLength: 1 },
    { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER },
  ],
};
const envelope = (required: readonly string[], members: object) => ({
  type: "object",
  additionalProperties: false,
  required: ["jsonrpc", ...required],
  properties: { jsonrpc: { const: "2.0" }, ...members },
});

const identified = compile<{ readonly id: RequestId }>({
  type: "object",
  required: ["id"],
  properties: { id: REQUEST_ID },
});
// Params of any kind belong to a request: the rule of the method refuses them, and an unknown method comes first.
const requestFrame = compile<JSONRPCRequest & { readonly id: RequestId }>(
  envelope(["id", "method"], { id: REQUEST_ID, method: { type: "string" }, params: true }),
);
const resultFrame = compile<JSONRPCSuccessResponse & { readonly id: RequestId }>(
  envelope(["id", "result"], { id: REQUEST_ID, result: true }),
);
const ERROR_MEMBER = { type: "object", required: ["code"], properties: { code: { type: "integer" } } };
const errorFrame = compile<JSONRPCErrorResponse & { readonly id: RequestId | null }>(
  envelope(["id", "error"], { id: { anyOf: [REQUEST_ID, { type: "null" }] }, error: ERROR_MEMBER }),
);
const upgradeRefusalFrame = compile<JSONRPCErrorResponse & { readonly id: null }>(
  envelope(["id", "error"], { id: { type: "null" }, error: ERROR_MEMBER }),
);
const jsonRpcMessage = compile<object>({ type: "object", required: ["jsonrpc"] });
const notificationFrame = compile<JSONRPCRequest & { readonly params: WorkerNotification }>(
  envelope(["method", "params"], {
    method: { const: "worker_notification" },
    params: {
      type: "object",
      additionalProperties: false,
      required: ["subscription", "result"],
      properties: { subscription: refTo("NonEmptyString"), result: refTo("WorkerNotificationPayload") },
    },
  }),
);

type RequestRead =
  | { readonly kind: "well_formed"; readonly id: RequestId; readonly request: JSONRPCRequest }
  | { readonly kind: "malformed"; readonly id: RequestId | null; readonly code: -32700 | -32600 };

function readRequest(text: string): RequestRead {
  try {
    const value = JSON.parse(text);
    if (requestFrame.Check(value)) return { kind: "well_formed", id: value.id, request: value };
    return { kind: "malformed", id: identified.Check(value) ? value.id : null, code: -32600 };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: "malformed", id: null, code: -32700 };
    throw error;
  }
}

/** The control plane refuses a longer request as too large (docs/design/wire-v0.md, 2.3). */
export const MAX_REQUEST_BYTES = 8 * 1024 ** 2;

export const isOversized = (text: string): boolean => Buffer.byteLength(text) > MAX_REQUEST_BYTES;

/** What a request that is about to be sent can be answered with. */
export function inspectRequest(text: string): SentRequest {
  const { kind, id } = readRequest(text);
  const size = isOversized(text) ? { isOversized: true } : {};
  return kind === "well_formed" ? { kind, id, ...size } : { kind, id, ...size };
}

/** A response, and its status when it is sent over HTTP. */
export interface WireReply {
  readonly text: string;
  readonly httpStatus: number;
}

const refusalReply = (id: RequestId | null, { code, message, data }: Refusal): WireReply => ({
  text: JSON.stringify(createJSONRPCErrorResponse(id, code, message, data)),
  httpStatus: httpStatus(code),
});

/** The answer to an HTTP request whose token is refused before its body is read. */
export const unauthorizedReply = (): WireReply => refusalReply(null, refuse(-32000).refusal);

/** The answer to a request that exceeds the size limit. The text is null when it was not read to its end. */
export const oversizedReply = (text: string | null): WireReply =>
  refusalReply(text === null ? null : readRequest(text).id, refuse(-32602, "the request is too large").refusal);

/**
 * The refusal in the body of a refused WebSocket upgrade, or null when the body is not a JSON-RPC message, such as that of
 * a proxy. An upgrade request has no id and can only be unauthorized (docs/design/wire-v0.md, 3): every other JSON-RPC
 * message is a WireViolation.
 */
export function parseUpgradeRefusal(body: string): Refusal<-32000> | null {
  try {
    const message = JSON.parse(body);
    if (!jsonRpcMessage.Check(message)) return null;
    if (!upgradeRefusalFrame.Check(message)) {
      throw new WireViolation(`refused upgrade: ${explain(upgradeRefusalFrame.Errors(message)[1])}`);
    }
    const refusal = checkRefusal(message.error);
    if (refusal.code !== -32000) throw new WireViolation(`refused upgrade: ${refusal.code} is not unauthorized`);
    return refusal;
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

export function notificationText(notification: WorkerNotification): string {
  const frame = createJSONRPCNotification("worker_notification", notification);
  if (!notificationFrame.Check(frame)) {
    throw new WireViolation(`worker_notification: ${explain(notificationFrame.Errors(frame)[1])}`);
  }
  return JSON.stringify(frame);
}

export type Handlers<M extends MethodName, Context> = {
  readonly [K in M]: (params: Params<K>, context: Context) => Result<K> | Promise<Result<K>>;
};

export interface WireServer<Context> {
  /** Answers one request. Rejects with WireViolation when a handler returns a result that its method does not have. */
  receive(text: string, context: Context): Promise<WireReply>;
}

/** Tells a wrong result, which must not be sent, from a WireViolation that a handler itself throws. */
class WrongResult extends WireViolation {}

/** `forbidden` methods exist, but not for these callers: they are unauthorized, whatever their params. */
export function createWireServer<M extends MethodName, Context>(
  handlers: Handlers<M, Context>,
  forbidden: readonly MethodName[] = [],
  /** Told of what a handler throws beside a refusal, which its caller does not learn. */
  onFailure: (error: Error) => void = (error) => console.warn("A handler failed:", error),
): WireServer<Context> {
  const server = new JSONRPCServer<Context>({ errorListener: () => {} });
  server.handleMethodNotFound = ({ id = null }) => {
    const { code, message, data } = refuse(-32601).refusal;
    return Promise.resolve(createJSONRPCErrorResponse(id, code, message, data));
  };
  server.mapErrorToJSONRPCErrorResponse = (id, error) => {
    if (error instanceof WrongResult) throw error;
    if (!(error instanceof RefusalError)) onFailure(error instanceof Error ? error : new Error(String(error)));
    const { code, message, data } = (error instanceof RefusalError ? error : refuse(-32603)).refusal;
    return createJSONRPCErrorResponse(id, code, message, data);
  };

  const add = <K extends M>(method: K): void => {
    const handler = handlers[method];
    const { params: paramsRule, result: resultRule } = methods[method];
    server.addMethod(method, async (params, context) => {
      if (!paramsRule.Check(params)) {
        throw refuse(-32602, `params of ${method}: ${explain(paramsRule.Errors(params)[1])}`);
      }
      const result = await handler(params, context);
      if (!resultRule.Check(result)) {
        throw new WrongResult(`result of ${method}: ${explain(resultRule.Errors(result)[1])}`);
      }
      return result;
    });
  };
  METHOD_NAMES.filter((name): name is M => Object.hasOwn(handlers, name)).forEach(add);
  for (const method of forbidden) server.addMethod(method, () => Promise.reject(refuse(-32000)));

  return {
    async receive(text, context) {
      const read = readRequest(text);
      if (read.kind === "malformed") return refusalReply(read.id, refuse(read.code).refusal);
      const response = await server.receive(read.request, context);
      if (response?.error) return refusalReply(read.id, checkRefusal(response.error));
      return { text: JSON.stringify(response), httpStatus: 200 };
    },
  };
}

type Inbound =
  | { readonly kind: "response"; readonly frame: JSONRPCResponse }
  | { readonly kind: "notification"; readonly frame: JSONRPCRequest };

function readInbound(text: string): Inbound {
  try {
    const value = JSON.parse(text);
    if (resultFrame.Check(value) || errorFrame.Check(value)) return { kind: "response", frame: value };
    if (notificationFrame.Check(value)) return { kind: "notification", frame: value };
    const nearest = identified.Check(value) ? resultFrame : notificationFrame;
    throw new WireViolation(`inbound message: neither a response nor a worker_notification: ${explain(nearest.Errors(value)[1])}`);
  } catch (error) {
    if (error instanceof SyntaxError) throw new WireViolation("inbound message: not JSON");
    throw error;
  }
}

/** Only who cannot read a request, or refuses to, does not know its id. A socket frame is always read to its end. */
function mayOmitId(code: ErrorCode, { kind, isOversized: isTooLarge = false }: SentRequest, transport: Transport): boolean {
  if (code === -32700 || code === -32600) return kind === "malformed";
  if (code === -32602) return isTooLarge && (kind === "malformed" || transport === "http");
  return code === -32000 && transport === "http";
}

function checkResponse<M extends MethodName>(
  method: M,
  response: JSONRPCResponse,
  sent: SentRequest,
  transport: Transport,
): WireResponse<M> {
  const { id } = response;
  const wrongId = () => new WireViolation(`response to ${method}: id ${JSON.stringify(id)} is not that of the request`);
  if (response.error) {
    const refusal = checkRefusal(response.error);
    if (id === null ? !mayOmitId(refusal.code, sent, transport) : id !== sent.id) throw wrongId();
    return { kind: "refusal", id, refusal };
  }
  if (sent.kind === "malformed") throw new WireViolation(`response to ${method}: a malformed request got a result`);
  if (id !== sent.id) throw wrongId();
  const { result } = response;
  const validator = methods[method].result;
  if (!validator.Check(result)) throw new WireViolation(`result of ${method}: ${explain(validator.Errors(result)[1])}`);
  return { kind: "result", id: sent.id, result };
}

/** The response in the text of an HTTP body. */
function readResponse(method: MethodName, text: string): JSONRPCResponse {
  const inbound = readInbound(text);
  if (inbound.kind === "notification") throw new WireViolation(`response to ${method}: a notification`);
  return inbound.frame;
}

/** Reads the response to a request that was sent as `method`. Throws WireViolation when it breaks the contract. */
export const parseResponse = <M extends MethodName>(method: M, text: string, sent: SentRequest, transport: Transport): WireResponse<M> =>
  checkResponse(method, readResponse(method, text), sent, transport);

export interface WireClient<M extends MethodName> {
  /** Rejects with RefusalError, with WireViolation, or with the error of the transport itself. */
  call<K extends M>(method: K, params: Params<K>, id?: RequestId): Promise<Result<K>>;
  /** Sends the text as it is, to test what is not a valid request. A refusal is an answer here, not an error. */
  raw<K extends M>(method: K, text: string): Promise<WireResponse<K>>;
}

type Send<M extends MethodName> = <K extends M>(method: K, text: string, sent: SentRequest) => Promise<WireResponse<K>>;

const wireClient = <M extends MethodName>(send: Send<M>): WireClient<M> => ({
  async call(method, params, id = crypto.randomUUID()) {
    const rule = methods[method].params;
    if (!rule.Check(params)) throw new WireViolation(`params of ${method}: ${explain(rule.Errors(params)[1])}`);
    const text = JSON.stringify(createJSONRPCRequest(id, method, params));
    const sent = inspectRequest(text);
    if (sent.kind === "malformed") throw new WireViolation(`request ${method}: ${JSON.stringify(id)} is not an id`);
    const response = await send(method, text, sent);
    if (response.kind === "refusal") throw new RefusalError(response.refusal);
    return response.result;
  },
  raw: async (method, text) => send(method, text, inspectRequest(text)),
});

/** A request that has no response yet. */
interface Pending {
  /** What the library knows the request by: its id, or a made-up one when it has none. */
  readonly key: RequestId;
  readonly sent: SentRequest;
  readonly transport: Transport;
  /** The id of the response as it was received. The library gets `key` instead, which a refusal may lack. */
  receivedId: RequestId | null;
  /** Why there is no response. The library would keep no more of it than the message. */
  failure: Error | null;
  /** The call itself, whose check of the response also decides about the frame. */
  exchanged: Promise<WireResponse<MethodName>> | null;
}

const pend = (sent: SentRequest, transport: Transport): Pending => ({
  key: sent.id ?? crypto.randomUUID(),
  sent,
  transport,
  receivedId: null,
  failure: null,
  exchanged: null,
});

/** The response as the library can match it to its request. */
function matched(request: Pending, frame: JSONRPCResponse): JSONRPCResponse {
  request.receivedId = frame.id;
  return { ...frame, id: request.key };
}

/** Sends a request through the library, and checks the response that the library returns for it. */
async function exchange<M extends MethodName>(
  rpc: Pick<JSONRPCClient<string>, "requestAdvanced">,
  method: M,
  request: Pending,
  text: string,
): Promise<WireResponse<M>> {
  const frame = await rpc.requestAdvanced(createJSONRPCRequest(request.key, method), text);
  if (request.failure) throw request.failure;
  return checkResponse(method, { ...frame, id: request.receivedId }, request.sent, request.transport);
}

/** A client that sends each request in an HTTP POST of its own. `post` returns the body of the response. */
export const createWireClient = <M extends MethodName>(post: (text: string) => Promise<string>): WireClient<M> =>
  wireClient<M>((method, text, sent) => {
    const request = pend(sent, "http");
    // The response belongs to its POST. With a client for each, two requests can have the same id, or none.
    const client: JSONRPCClient<string> = new JSONRPCClient(async (_request, body) => {
      try {
        client.receive(matched(request, readResponse(method, await post(body))));
      } catch (error) {
        request.failure = error instanceof Error ? error : new Error(String(error));
        throw error;
      }
    });
    return exchange(client, method, request, text);
  });

export interface WirePeer<M extends MethodName> extends WireClient<M> {
  /**
   * Takes one frame from the socket. Rejects with WireViolation when the frame breaks the contract. The call that such a
   * frame answers rejects too. Others stay pending until `fail`.
   */
  receive(text: string): Promise<void>;
  /** Rejects every pending call with this error, such as when the socket has closed. */
  fail(error: Error): void;
}

/** The worker or admin end of a WebSocket: it sends requests, and receives responses and notifications. */
export function createWirePeer<M extends MethodName>({
  send,
  onNotification,
}: {
  readonly send: (text: string) => void;
  readonly onNotification: (notification: WorkerNotification) => void;
}): WirePeer<M> {
  const pending = new Map<RequestId, Pending>();

  const server = new JSONRPCServer({
    // The library would drop what the callback throws, because a notification has no response.
    errorListener: (_message, error) => {
      throw error;
    },
  });
  server.addMethod("worker_notification", onNotification);
  const client = new JSONRPCClient<string>(({ id }, text) => {
    try {
      send(text);
    } catch (error) {
      const request = pending.get(id);
      if (request) request.failure = error instanceof Error ? error : new Error(String(error));
      pending.delete(id);
      throw error;
    }
  });
  const rpc = new JSONRPCServerAndClient<void, string>(server, client);

  // A refusal without an id does not say which request it answers, so only one malformed request is in flight. That
  // includes one with an id: it can be refused without it.
  const malformed = () => pending.values().find(({ sent }) => sent.kind === "malformed");

  return {
    ...wireClient<M>(async (method, text, sent) => {
      const request = pend(sent, "websocket");
      const { key } = request;
      if (pending.has(key)) throw new WireViolation(`request ${method}: id ${JSON.stringify(key)} is still pending`);
      if (sent.kind === "malformed" && malformed()) {
        throw new WireViolation(`request ${method}: another malformed request is still pending`);
      }
      pending.set(key, request);
      const exchanged = exchange(rpc, method, request, text);
      request.exchanged = exchanged;
      return exchanged;
    }),
    async receive(text) {
      const inbound = readInbound(text);
      if (inbound.kind === "notification") return rpc.receiveAndSend(inbound.frame, undefined, "");
      const { id } = inbound.frame;
      const request = id === null ? malformed() : pending.get(id);
      if (!request) throw new WireViolation(`response with id ${JSON.stringify(id)}: no pending request has this id`);
      pending.delete(request.key);
      await rpc.receiveAndSend(matched(request, inbound.frame), undefined, "");
      await request.exchanged;
    },
    fail(error) {
      for (const request of pending.values()) request.failure = error;
      pending.clear();
      rpc.rejectAllPendingRequests(error.message);
    },
  };
}
