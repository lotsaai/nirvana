import type { JobId } from "./types.ts";
import type { Disposable } from "@cloudflare/workers-types";
import { status } from "elysia";

export type AdminError = { missing: string } | { conflict: string; job_id: JobId | undefined };
export const missing = (what: string): AdminError => ({ missing: `no such ${what}` });
export const conflict = (reason: string, jobId?: JobId): AdminError => ({ conflict: reason, job_id: jobId });

export const isError = (r: object): r is AdminError => "missing" in r || "conflict" in r;
export const failure = (r: AdminError) =>
  "missing" in r
    ? status(404, { error: r.missing })
    : status(409, { error: r.conflict, ...(r.job_id === undefined ? {} : { job_id: r.job_id }) });

// What RPC returns is disposable, which is how the compiler tells an error of the control object from its answer.
export function outcome<T extends object>(r: T | (AdminError & Disposable)) {
  return isError(r) ? failure(r) : r;
}
