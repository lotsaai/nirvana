import type { WorkerMethod, WorkerTags } from "@nirvana/wire";
import type { RetryPolicy } from "../../lib/timing.ts";

/** The interval is in milliseconds. */
export interface LeaseSettings {
  readonly token: string;
  readonly version: string;
  readonly tags: WorkerTags;
  readonly capacity: number;
  readonly retry: RetryPolicy;
  readonly claimInterval: number;
}

/** One connection to the control plane. */
export interface ControlConnection {
  send(request: string): void;
  /** Ends, or fails with the reason, when the connection does. A frame that is not text comes as an empty one. */
  readonly incoming: AsyncIterable<string>;
  close(): void;
}

export interface ControlLink {
  /** Resolves when messages can be sent. */
  connect(token: string): Promise<ControlConnection>;
}

/** What has happened to an execution. The control plane has to answer each of them. */
export type ReportMethod = Extract<WorkerMethod, "job_started" | "job_publishing" | "job_finished">;
