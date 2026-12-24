import { status } from "elysia";
import type { Model } from "./model.ts";

/** A refusal has a status that the worker never retries. */
export function answer<T extends object>(r: T | Model["refused"]) {
  if (!("refusal" in r)) return r;
  return r.refusal === "bad_request" ? status(400, r) : status(409, r);
}
