import type { WorkerId, WorkerTags } from "@nirvana/wire";

export interface Worker {
  readonly id: WorkerId;
  readonly host: string;
  /** The token itself is not kept. */
  readonly tokenHash: string;
  /** As stated when the worker last subscribed. */
  readonly version: string | null;
  readonly tags: WorkerTags | null;
  readonly capacity: number | null;
}
