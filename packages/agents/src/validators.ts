import type { AgentSessionId, CallId, QuestionId } from "./types.ts";

// The ids that a harness gives. Their form is its own; an empty one is a defect.

function given(value: string, what: string): string {
  if (value === "") throw new Error(`the harness gave an empty ${what}`);
  return value;
}

export const agentSessionId = (value: string) => given(value, "session id") as AgentSessionId;
export const questionId = (value: string) => given(value, "question id") as QuestionId;
export const callId = (value: string) => given(value, "tool call id") as CallId;
