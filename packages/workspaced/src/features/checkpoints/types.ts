import type { CheckpointResult, CommitId } from "@nirvana/wire";

/** What another worker needs to go on from here (docs/design/wire-v0.md, 7). What can be large is a file. */
export interface Checkpoint {
  /** The session files of the harness, by their path in the session folder. */
  readonly transcript: ReadonlyMap<string, string>;
  readonly base: CommitId;
  /** Null in the checkpoint of an execution that failed or was cancelled, whatever its agent reported. */
  readonly result: CheckpointResult | null;
  /** An empty file when nothing has changed. Null when `result` is. */
  readonly bundle: string | null;
}
