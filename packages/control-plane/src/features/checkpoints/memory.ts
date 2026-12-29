import { createHmac, timingSafeEqual } from "node:crypto";
import { executionId } from "@nirvana/wire";
import type { ExecutionId, SignedUrl, Timestamp } from "@nirvana/wire";
import type { Time } from "../../lib/time.ts";
import type { CheckpointStore } from "./types.ts";

export const CHECKPOINT_PATH = "/checkpoints/";
const CONTENT_TYPE = "application/zstd";
/** 5 GiB minus 5 MiB, the largest single upload. */
const MAX_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

/** Null when the body is larger than a checkpoint may be. Rejects when the client goes away before its end. */
async function readBody({ body }: Request): Promise<Blob | null> {
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  for await (const chunk of body ?? []) {
    size += chunk.length;
    if (size > MAX_BYTES) return null;
    chunks.push(chunk);
  }
  return new Blob(chunks, { type: CONTENT_TYPE });
}

/** An object storage in this process, behind URLs that it signs. */
export function createMemoryCheckpoints({ secret, time }: { readonly secret: Uint8Array; readonly time: Time }): CheckpointStore {
  // shortcut: checkpoints are held in memory, so all of them together have to fit there. Replace when storage is chosen.
  const checkpoints = new Map<ExecutionId, Blob>();

  const signatureOf = (operation: string, path: string, expiresAt: string): Buffer =>
    createHmac("sha256", secret).update(`${operation}\n${path}\n${expiresAt}`).digest();

  function sign(operation: "PUT" | "GET", execution: ExecutionId, expiresAt: Timestamp, origin: string): SignedUrl {
    const url = new URL(`${CHECKPOINT_PATH}${execution}`, origin);
    url.searchParams.set("expires", expiresAt);
    url.searchParams.set("signature", signatureOf(operation, url.pathname, expiresAt).toString("hex"));
    return { url: url.href, expires_at: expiresAt };
  }

  function isSigned(operation: string, { pathname, searchParams }: URL): boolean {
    const expiresAt = searchParams.get("expires") ?? "";
    const given = Buffer.from(searchParams.get("signature") ?? "", "hex");
    const expected = signatureOf(operation, pathname, expiresAt);
    // An invalid date gives NaN, which is not later than now.
    return given.length === expected.length && timingSafeEqual(given, expected) && Date.parse(expiresAt) > time.now().getTime();
  }

  return {
    grantUpload: (execution, expiresAt, origin) => sign("PUT", execution, expiresAt, origin),
    grantDownload: (execution, expiresAt, origin) => sign("GET", execution, expiresAt, origin),
    exists: async (execution) => checkpoints.has(execution),
    async transfer(request) {
      const url = new URL(request.url);
      if (!isSigned(request.method, url)) return new Response("the URL has expired, or is not signed for this", { status: 403 });
      // The signature covers the path, so it is one that was made here.
      const execution = executionId(url.pathname.slice(CHECKPOINT_PATH.length));

      if (request.method === "GET") {
        const checkpoint = checkpoints.get(execution);
        return checkpoint ? new Response(checkpoint) : new Response("no such checkpoint", { status: 404 });
      }
      if (request.headers.get("content-type") !== CONTENT_TYPE) {
        return new Response(`the content type must be ${CONTENT_TYPE}`, { status: 400 });
      }
      const declared = request.headers.get("content-length");
      if (declared !== null && !/^\d+$/u.test(declared)) return new Response("invalid Content-Length", { status: 400 });
      const checkpoint = Number(declared) > MAX_BYTES ? null : await readBody(request);
      if (!checkpoint) return new Response(`a checkpoint has at most ${MAX_BYTES} bytes`, { status: 413 });
      if (request.signal.aborted || (declared !== null && checkpoint.size !== Number(declared))) {
        return new Response("the upload is incomplete", { status: 400 });
      }
      checkpoints.set(execution, checkpoint);
      return new Response(null, { status: 200 });
    },
  };
}
