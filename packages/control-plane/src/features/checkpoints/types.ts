import type { ExecutionId, SignedUrl, Timestamp } from "@nirvana/wire";

/** The object storage. Its URLs are computed: that changes nothing, and waits for nothing. */
export interface CheckpointAccess {
  /** `origin` is the base URL under which the holder of the URL reaches the control plane. */
  grantUpload(execution: ExecutionId, expiresAt: Timestamp, origin: string): SignedUrl;
  grantDownload(execution: ExecutionId, expiresAt: Timestamp, origin: string): SignedUrl;
  exists(execution: ExecutionId): Promise<boolean>;
}

/** An object storage that this program serves itself. */
export interface CheckpointStore extends CheckpointAccess {
  /** Answers a request to a signed URL. */
  transfer(request: Request): Promise<Response>;
}
