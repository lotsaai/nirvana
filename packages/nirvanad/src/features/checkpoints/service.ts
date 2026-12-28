import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { executionId, timestamp } from "@nirvana/wire";
import type { ExecutionId, SignedUrl } from "@nirvana/wire";
import type { CheckpointOperation, UrlTerms } from "./types.ts";

export const CHECKPOINT_PATH = "/checkpoints/";
const CONTENT_TYPE = "application/zstd";
/** 5 GiB minus 5 MiB, the largest single upload. */
const MAX_BYTES = 5 * 1024 ** 3 - 5 * 1024 ** 2;

const secret = randomBytes(32);
// shortcut: checkpoints are held in memory, so all of them together have to fit there. Replace when storage is chosen.
const checkpoints = new Map<ExecutionId, Blob>();

const signatureOf = (operation: string, path: string, expiresAt: string): Buffer =>
  createHmac("sha256", secret).update(`${operation}\n${path}\n${expiresAt}`).digest();

export function signCheckpointUrl(operation: CheckpointOperation, execution: ExecutionId, { origin, ttl }: UrlTerms): SignedUrl {
  const expiresAt = timestamp(new Date(Date.now() + ttl * 1000).toISOString());
  const url = new URL(`${CHECKPOINT_PATH}${execution}`, origin);
  url.searchParams.set("expires", expiresAt);
  url.searchParams.set("signature", signatureOf(operation, url.pathname, expiresAt).toString("hex"));
  return { url: url.href, expires_at: expiresAt };
}

export const hasCheckpoint = (execution: ExecutionId): boolean => checkpoints.has(execution);

function isSigned(operation: string, { pathname, searchParams }: URL): boolean {
  const expiresAt = searchParams.get("expires") ?? "";
  const given = Buffer.from(searchParams.get("signature") ?? "", "hex");
  const expected = signatureOf(operation, pathname, expiresAt);
  // An invalid date gives NaN, which is not later than now.
  return given.length === expected.length && timingSafeEqual(given, expected) && Date.parse(expiresAt) > Date.now();
}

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

/** Answers a request to a signed URL. */
export async function transferCheckpoint(request: Request): Promise<Response> {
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
}
