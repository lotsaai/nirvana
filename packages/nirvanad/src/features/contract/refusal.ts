import type { Model, Refusal } from "./model.ts";

export const refuse = (refusal: Refusal, detail?: string): Model["refused"] => (detail === undefined ? { refusal } : { refusal, detail });
