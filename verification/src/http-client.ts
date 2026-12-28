import { isDeepStrictEqual } from "node:util";
import { createWireClient, httpStatus, RefusalError, WireViolation } from "@nirvana/wire";
import type { AdminMethod, ErrorCode, Params, RequestId, Result, WireClient, WireResponse, WorkerMethod } from "@nirvana/wire";
import type { Evidence } from "./evidence.ts";
import { DEFAULT_TIMEOUT_MS } from "./waiting.ts";

/** The control plane refuses a worker method over HTTP, which a test can only see when it can send one. */
export type ControlPlaneMethod = AdminMethod | WorkerMethod;

export interface ClientOptions {
  /** The base HTTP URL of the control plane, without `/rpc`. */
  readonly url: string;
  /** Null sends no Authorization header. */
  readonly token: string | null;
  readonly evidence: Evidence;
  /** The name of this client in the trace. */
  readonly label: string;
}

export interface HealthResponse {
  readonly status: number;
  readonly body: string;
}

/** `GET /healthz`. The server is ready when `isReady` accepts the answer. */
export async function getHealth(url: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<HealthResponse> {
  const response = await fetch(new URL("/healthz", url), { signal: AbortSignal.timeout(timeoutMs) });
  return { status: response.status, body: await response.text() };
}

export function isReady({ status, body }: HealthResponse): boolean {
  if (status !== 200) return false;
  try {
    return isDeepStrictEqual(JSON.parse(body), { status: "ok" });
  } catch {
    return false;
  }
}

export const authorization = (token: string | null): Record<string, string> => (token === null ? {} : { Authorization: `Bearer ${token}` });

/** The statuses that docs/design/wire-v0.md, 2.3 allows. Only a transient error has a choice. */
const statusesOf = (code: ErrorCode): readonly number[] => (code === -32603 ? [500, 419, 429, 502, 503, 504] : [httpStatus(code)]);

interface Exchange {
  readonly client: WireClient<ControlPlaneMethod>;
  /** Null for a result. */
  checkStatus(refusal: ErrorCode | null): void;
}

/** Calls the control plane with `POST /rpc`, and rejects with WireViolation whatever breaks the wire contract. */
export class HttpClient {
  readonly #options: ClientOptions;

  constructor(options: ClientOptions) {
    this.#options = options;
    if (options.token !== null) options.evidence.addSecret(options.token);
  }

  /** Rejects with RefusalError when the control plane refuses the call. */
  async call<M extends ControlPlaneMethod>(method: M, params: Params<M>, id?: RequestId): Promise<Result<M>> {
    const { client, checkStatus } = this.#exchange();
    try {
      const result = await client.call(method, params, id);
      checkStatus(null);
      return result;
    } catch (error) {
      if (error instanceof RefusalError) checkStatus(error.refusal.code);
      throw error;
    }
  }

  /** Sends the text as it is. A refusal is returned. */
  async raw<M extends ControlPlaneMethod>(method: M, text: string): Promise<WireResponse<M>> {
    const { client, checkStatus } = this.#exchange();
    const response = await client.raw(method, text);
    checkStatus(response.kind === "refusal" ? response.refusal.code : null);
    return response;
  }

  /** Rejects unless the control plane says that it is ready. */
  async healthz(): Promise<void> {
    const health = await getHealth(this.#options.url);
    if (!isReady(health)) throw new WireViolation(`GET /healthz: status ${health.status}, body ${health.body}`);
  }

  /** A client for one call: the status of its response belongs to that call. */
  #exchange(): Exchange {
    const { url, token, evidence, label } = this.#options;
    let status = 0;
    const client = createWireClient<ControlPlaneMethod>(async (text) => {
      evidence.trace({ direction: "sent", connection: label, transport: "http", frame: text });
      const response = await fetch(new URL("/rpc", url), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authorization(token) },
        body: text,
        redirect: "manual",
        signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      });
      const body = await response.text();
      evidence.trace({ direction: "received", connection: label, transport: "http", frame: body });
      ({ status } = response);
      const contentType = response.headers.get("content-type") ?? "none";
      if (!/^application\/json\s*(?:;|$)/iu.test(contentType)) {
        throw new WireViolation(`HTTP response ${status}: content type ${contentType}, expected application/json`);
      }
      return body;
    });
    return {
      client,
      checkStatus(refusal) {
        const allowed = refusal === null ? [200] : statusesOf(refusal);
        if (!allowed.includes(status)) {
          throw new WireViolation(`HTTP status ${status} for ${refusal ?? "a result"}, expected ${allowed.join(" or ")}`);
        }
      },
    };
  }
}
