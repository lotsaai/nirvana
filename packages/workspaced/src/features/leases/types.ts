import type { WorkerMethod, WorkerTags } from "@nirvana/wire";
import type { RetryPolicy } from "../../lib/timing.ts";

/** Intervals and timeouts are in milliseconds. */
export interface LeaseSettings {
  readonly controlUrl: string;
  readonly token: string;
  readonly version: string;
  readonly tags: WorkerTags;
  readonly capacity: number;
  readonly retry: RetryPolicy;
  readonly pingInterval: number;
  readonly pongTimeout: number;
  readonly claimInterval: number;
}

/** What has happened to an execution. The control plane has to answer each of them. */
export type ReportMethod = Extract<WorkerMethod, "job_started" | "job_publishing" | "job_finished">;
