import type { CheckpointAccess } from "@nirvana/control-plane";
import type { ExecutionId, SignedUrl, Timestamp } from "@nirvana/wire";
import type { VirtualTime } from "./time.ts";

interface Grant {
  readonly operation: "upload" | "download";
  readonly execution: ExecutionId;
  readonly expiresAt: Timestamp;
  readonly origin: string;
}

/** An object storage behind opaque URLs, each of which is good for one operation, one object and some time. */
export class ObjectStorage implements CheckpointAccess {
  readonly objects = new Map<ExecutionId, Uint8Array>();
  readonly grants = new Map<string, Grant>();
  /** The objects that were asked for, in order. */
  readonly lookups: ExecutionId[] = [];
  /** Makes every URL fail. */
  grantFailure: Error | null = null;
  /** Makes every lookup fail. */
  lookupFailure: Error | null = null;
  /** Holds every lookup until it settles. */
  lookupGate: Promise<null> | null = null;
  readonly #time: VirtualTime;

  constructor(time: VirtualTime) {
    this.#time = time;
  }

  #grant(grant: Grant): SignedUrl {
    if (this.grantFailure) throw this.grantFailure;
    const url = `https://storage.test/object?ticket=${this.grants.size + 1}`;
    this.grants.set(url, grant);
    return { url, expires_at: grant.expiresAt };
  }

  grantUpload = (execution: ExecutionId, expiresAt: Timestamp, origin: string): SignedUrl =>
    this.#grant({ operation: "upload", execution, expiresAt, origin });
  grantDownload = (execution: ExecutionId, expiresAt: Timestamp, origin: string): SignedUrl =>
    this.#grant({ operation: "download", execution, expiresAt, origin });

  async exists(execution: ExecutionId): Promise<boolean> {
    this.lookups.push(execution);
    await this.lookupGate;
    if (this.lookupFailure) throw this.lookupFailure;
    return this.objects.has(execution);
  }

  /** Whom the URL belongs to, or null when it is not good for this any more. */
  admit(operation: Grant["operation"], url: string): ExecutionId | null {
    const grant = this.grants.get(url);
    if (grant?.operation !== operation || this.#time.now().getTime() >= Date.parse(grant.expiresAt)) return null;
    return grant.execution;
  }

  /** The HTTP status that an upload would get. */
  put(url: string, bytes: Uint8Array): 200 | 403 {
    const execution = this.admit("upload", url);
    if (!execution) return 403;
    this.objects.set(execution, bytes.slice());
    return 200;
  }

  /** The object, or the HTTP status that a download would get instead. */
  get(url: string): Uint8Array | 403 | 404 {
    const execution = this.admit("download", url);
    if (!execution) return 403;
    return this.objects.get(execution)?.slice() ?? 404;
  }
}
