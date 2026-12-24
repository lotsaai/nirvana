import type { ExecutionId, LeaseId, Model } from "@nirvana/nirvanad/model";
import type { RetrySettings } from "../../lib/config.ts";
import { boolean, object, parseJson } from "../../lib/json.ts";
import { request, type Answer } from "./calls.ts";

// checkpoint_upload and checkpoint_read. An attempt may take long, as long as data is transferred.

const IDLE_MS = 2000;
const CHUNK_BYTES = 64 * 1024;

export type Holder = { url: string; token: string; retry: RetrySettings; leaseId: LeaseId };

const address = (h: Holder, executionId: ExecutionId) => `${h.url}/executions/${executionId}/checkpoint`;
const headersOf = (h: Holder) => ({ authorization: `Bearer ${h.token}`, "lease-id": h.leaseId });

/** The signal aborts 2 seconds after the last call of `moved`. */
function idleLimit() {
  const controller = new AbortController();
  let latest: AbortSignal;
  const moved = () => {
    const timeout = AbortSignal.timeout(IDLE_MS);
    latest = timeout;
    timeout.addEventListener("abort", () => {
      if (timeout === latest) controller.abort(new Error("nothing was transferred for 2 seconds"));
    });
  };
  moved();
  return { signal: controller.signal, moved };
}

function failure(status: number, text: string): { data: null; error: { status: number; value: object | string } } {
  return { data: null, error: { status, value: text.startsWith("{") ? object(parseJson(text), "the answer") : text } };
}

export function uploadCheckpoint(h: Holder, executionId: ExecutionId, archive: Uint8Array): Promise<Answer<Model["accepted"]>> {
  return request(async () => {
    const { signal, moved } = idleLimit();
    let offset = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        moved();
        if (offset >= archive.byteLength) return stream.close();
        stream.enqueue(archive.subarray(offset, offset + CHUNK_BYTES));
        offset += CHUNK_BYTES;
      },
    });
    const headers = { ...headersOf(h), "content-length": String(archive.byteLength) };
    const r = await fetch(address(h, executionId), { method: "PUT", headers, body, signal });
    const text = await r.text();
    if (r.status !== 200) return failure(r.status, text);
    return { data: { cancelling: boolean(object(parseJson(text), "the answer"), "cancelling", "the answer") }, error: null };
  }, h.retry);
}

/** `missing`: the control plane has answered that there is no such checkpoint. */
export function downloadCheckpoint(h: Holder, executionId: ExecutionId): Promise<Answer<Uint8Array | "missing">> {
  return request<Uint8Array | "missing">(async () => {
    const { signal, moved } = idleLimit();
    const r = await fetch(address(h, executionId), { headers: headersOf(h), signal });
    if (r.status === 404) return { data: "missing", error: null };
    if (r.status !== 200 || !r.body) return failure(r.status, await r.text());
    const chunks: Uint8Array[] = [];
    for await (const chunk of r.body) {
      moved();
      chunks.push(chunk);
    }
    return { data: Buffer.concat(chunks), error: null };
  }, h.retry);
}
