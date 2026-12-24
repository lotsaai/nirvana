import type { ReadableStream as CloudflareStream } from "@cloudflare/workers-types";

/** A checkpoint as R2 holds it: a tar archive compressed with zstd. Null when there is none. */
export type StoredCheckpoint = { body: CloudflareStream | null };
