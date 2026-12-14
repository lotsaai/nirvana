import type { AgentEvent, AgentEventEnvelope } from "../src/types.ts";

/** Throws a clear test-setup error when a value that must exist does not. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to exist`);
  return value;
}

/** The first event of a type, or a test failure naming the type. */
export function eventOf<T extends AgentEvent["type"]>(events: readonly AgentEventEnvelope[], type: T): Extract<AgentEvent, { type: T }> {
  for (const e of events) if (e.event.type === type) return e.event as Extract<AgentEvent, { type: T }>;
  throw new Error(`expected a "${type}" event`);
}

/** The last event of a run (always "settled" in a well-formed run). */
export function lastEvent(events: readonly AgentEventEnvelope[]): AgentEvent {
  return must(events.at(-1), "a last event").event;
}
