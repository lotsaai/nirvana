import type { CheckpointResult, CommitId, ExecutionId, SignedUrl } from "@nirvana/wire";
import type { Content } from "../../lib/content.ts";
import type { TarFile } from "../../lib/tar.ts";

/** A session file of the harness, by its path in the session folder. */
export interface SessionFile {
  readonly path: string;
  readonly content: Content;
}

/** What another worker needs to go on from here (docs/design/wire-v0.md, 7). */
export interface Checkpoint {
  readonly base: CommitId;
  readonly transcript: readonly SessionFile[];
  /** Null in the checkpoint of an execution that failed or was cancelled, whatever its agent reported. */
  readonly result: CheckpointResult | null;
  /** A git bundle, which is empty when nothing has changed. Null when `result` is. */
  readonly work: Content | null;
}

/** A checkpoint in its archive. Its large files stay there until they are read. */
export interface StoredCheckpoint extends Omit<Checkpoint, "transcript"> {
  /** The session files, in one pass over the archive. */
  transcript(): AsyncIterable<TarFile>;
}

/** Moves the bytes of an archive in one attempt. It rejects with the reason of the signal when that ends it. */
export interface CheckpointTransfer {
  /** Returns the HTTP status. */
  upload(destination: SignedUrl, archive: Content, signal: AbortSignal): Promise<number>;
  /** Returns the HTTP status when there is no archive. What was received can be read while the execution is in the journal. */
  download(source: SignedUrl, execution: ExecutionId, signal: AbortSignal): Promise<Content | number>;
}
