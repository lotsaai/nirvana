import { createHmac, randomBytes } from "node:crypto";
import { executionId, WireViolation } from "@nirvana/wire";
import type { ExecutionId, SignedUrl, Timestamp } from "@nirvana/wire";

export type StoreOperation = "PUT" | "GET";
export type StoreFault = 403 | 404 | 503;

export interface StoreRequest {
  readonly method: string;
  /** With its signature, so that a test can tell whether a retry used a new URL. */
  readonly url: string;
  readonly path: string;
  /** `aborted` when the client went away before it had sent the whole body. */
  readonly status: number | "aborted";
}

const PREFIX = "/checkpoints/";
const CONTENT_TYPE = "application/zstd";

/** Null when the path is not that of a checkpoint. */
function executionOf(path: string): ExecutionId | null {
  if (!path.startsWith(PREFIX)) return null;
  try {
    return executionId(path.slice(PREFIX.length));
  } catch (error) {
    if (error instanceof WireViolation) return null;
    throw error;
  }
}

const isOperation = (method: string): method is StoreOperation => method === "PUT" || method === "GET";

/** Object storage with presigned URLs, on a loopback port. */
export class FakeObjectStore {
  readonly #secret = randomBytes(32);
  readonly #objects = new Map<ExecutionId, Uint8Array>();
  readonly #faults: Record<StoreOperation, StoreFault[]> = { PUT: [], GET: [] };
  /** The URLs that got an injected 403. */
  readonly #expiredUrls = new Set<string>();
  readonly #requests: StoreRequest[] = [];
  readonly #server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    // R2 accepts almost 5 GiB in one PUT. Bun's default limit is far below that.
    maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    fetch: (request) => this.#answer(request),
  });

  get requests(): readonly StoreRequest[] {
    return this.#requests;
  }

  /** Each URL is a new one, also for equal arguments. */
  signedUrl(execution: ExecutionId, operation: StoreOperation, expiresAt: Timestamp): SignedUrl {
    const url = new URL(`${PREFIX}${execution}`, this.#server.url);
    const nonce = crypto.randomUUID();
    url.searchParams.set("X-Amz-Expires", expiresAt);
    url.searchParams.set("X-Amz-Nonce", nonce);
    url.searchParams.set("X-Amz-Signature", this.#signature(operation, url.pathname, expiresAt, nonce));
    return { url: url.href, expires_at: expiresAt };
  }

  /**
   * The next request of this operation that would have been accepted gets this status. Faults of one operation are used
   * in the order they were added. After a 403 the URL of that request stays expired.
   */
  failNext(operation: StoreOperation, status: StoreFault): void {
    this.#faults[operation].push(status);
  }

  has(execution: ExecutionId): boolean {
    return this.#objects.has(execution);
  }

  bytes(execution: ExecutionId): Uint8Array {
    const bytes = this.#objects.get(execution);
    if (!bytes) throw new Error(`the store has no checkpoint of ${execution}`);
    return bytes;
  }

  put(execution: ExecutionId, bytes: Uint8Array): void {
    this.#objects.set(execution, bytes);
  }

  async stop(): Promise<void> {
    await this.#server.stop(true);
  }

  #signature(operation: string, path: string, expiresAt: string, nonce: string): string {
    return createHmac("sha256", this.#secret).update(`${operation}\n${path}\n${expiresAt}\n${nonce}`).digest("hex");
  }

  async #answer(request: Request): Promise<Response> {
    const { pathname: path, searchParams } = new URL(request.url);
    const { method, url } = request;
    try {
      const response = await this.#handle(request, path, searchParams);
      this.#requests.push({ method, url, path, status: response.status });
      return response;
    } catch (error) {
      if (!request.signal.aborted) throw error;
      this.#requests.push({ method, url, path, status: "aborted" });
      return new Response(null, { status: 400 });
    }
  }

  async #handle(request: Request, path: string, query: URLSearchParams): Promise<Response> {
    const { method, url } = request;
    if (!isOperation(method)) return new Response("signed for another method", { status: 403 });
    const execution = executionOf(path);
    if (execution === null) return new Response("no such object", { status: 404 });

    const expiresAt = query.get("X-Amz-Expires") ?? "";
    if (query.get("X-Amz-Signature") !== this.#signature(method, path, expiresAt, query.get("X-Amz-Nonce") ?? "")) {
      return new Response("wrong signature", { status: 403 });
    }
    // A leap second is a valid Timestamp that Date.parse does not know: NaN has to count as expired.
    if (this.#expiredUrls.has(url) || !(Date.parse(expiresAt) > Date.now())) return new Response("expired", { status: 403 });
    if (method === "PUT" && request.headers.get("content-type") !== CONTENT_TYPE) {
      return new Response(`the content type must be ${CONTENT_TYPE}`, { status: 400 });
    }

    const fault = this.#faults[method].shift();
    if (fault === 403) this.#expiredUrls.add(url);
    if (fault !== undefined) return new Response("injected fault", { status: fault });

    if (method === "GET") {
      const bytes = this.#objects.get(execution);
      return bytes ? new Response(bytes, { headers: { "Content-Type": CONTENT_TYPE } }) : new Response("no such object", { status: 404 });
    }
    const bytes = await request.bytes();
    if (request.signal.aborted) throw new Error("the upload was aborted");
    this.#objects.set(execution, bytes);
    return new Response(null, { status: 200 });
  }
}
