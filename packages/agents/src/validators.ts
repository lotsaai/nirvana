import { z } from "zod";
import type { AgentSessionId, CallId, QuestionId, ToolInput } from "./types.ts";

// The ids that a harness gives. Their form is its own; an empty one is a defect.

function given(value: string, what: string): string {
  if (value === "") throw new Error(`the harness gave an empty ${what}`);
  return value;
}

export const agentSessionId = (value: string) => given(value, "session id") as AgentSessionId;
export const questionId = (value: string) => given(value, "question id") as QuestionId;
export const callId = (value: string) => given(value, "tool call id") as CallId;

type Candidate = object | string | number | boolean | bigint | symbol | null | undefined;

function isToolInput<T>(input: T): boolean {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  const pending: { readonly value: Candidate; readonly exit: boolean }[] = [{ value: input, exit: false }];
  const parents = new Set<object>();
  for (let item = pending.pop(); item; item = pending.pop()) {
    const { value, exit } = item;
    if (value === null || typeof value === "string" || typeof value === "boolean") continue;
    if (typeof value === "number" && Number.isFinite(value)) continue;
    if (typeof value !== "object") return false;
    if (exit) {
      parents.delete(value);
      continue;
    }
    if (parents.has(value)) return false;
    parents.add(value);
    pending.push({ value, exit: true });
    if (Array.isArray(value)) {
      const elements: readonly Candidate[] = value;
      for (const element of elements) pending.push({ value: element, exit: false });
    } else {
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) return false;
      const entries: readonly Candidate[] = Object.values(value);
      for (const element of entries) pending.push({ value: element, exit: false });
    }
  }
  return true;
}

/** Validate SDK data without rebuilding objects or dropping keys. */
export const sdkToolInput = z.custom<ToolInput>(isToolInput, "SDK tool input must be a JSON object");
