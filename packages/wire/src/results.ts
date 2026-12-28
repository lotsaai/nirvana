import type { Refusal } from "./rpc-types.ts";
import type { QuestionItem, WorkerResultInputValid, WorkerResultInputWire } from "./types.ts";
import { defs, explain, parseDef, WireViolation } from "./validators.ts";

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly refusal: Refusal<-32602> };

const badRequest = (message: string): { readonly ok: false; readonly refusal: Refusal<-32602> } => ({
  ok: false,
  refusal: { code: -32602, message, data: { reason: "bad_request" } },
});

/** Check 1 of `job_finished` (docs/design/v0.md, 5.4): the structure of the result. */
export function checkResultWire(json: string): Checked<WorkerResultInputWire> {
  try {
    return { ok: true, value: parseDef("WorkerResultInputWire", json) };
  } catch (error) {
    if (error instanceof WireViolation) return badRequest(error.message);
    throw error;
  }
}

/** Check 7 of `job_finished`: which fields go with the reason. It has to wait until the lease has been renewed. */
export function checkResultValid(result: WorkerResultInputWire): Checked<WorkerResultInputValid> {
  const validator = defs.WorkerResultInputValid;
  if (validator.Check(result)) return { ok: true, value: result };
  return badRequest(`WorkerResultInputValid: ${explain(validator.Errors(result)[1])}`);
}

const indentContinuation = (text: string): string => text.replaceAll(/\r\n|\r|\n/gu, "\n  ");

/** The text of a request for input (docs/design/wire-v0.md, 8.3). Only a question or an option starts at column 0. */
export const renderQuestions = (questions: readonly QuestionItem[]): string =>
  questions
    .map(({ text, options = [] }) => [indentContinuation(text), ...options.map((option) => `- ${indentContinuation(option)}`)].join("\n"))
    .join("\n\n");
