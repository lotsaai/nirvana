import type { Workspace } from "@nirvana/workspace";

/**
 * The boundary between nirvana and a coding-agent SDK. Everything above this file is SDK-agnostic:
 * the daemon and control plane only ever see SessionSpec, AgentEvent and ResultEnvelope.
 */

/** Any JSON value: tool inputs and handle fields are plain JSON. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

export type AgentKind = "claude" | "pi";

export interface SessionSpec {
  taskId: string;
  /** The task prompt (first user message). */
  prompt: string;
  /** Provider-qualified model id, e.g. "claude-sonnet-4-5" or "openai-codex/gpt-6.2-sol". Adapter default if unset. */
  model?: string;
  /** Appended to the agent's own system prompt; never replaces it (the machine's own setup still loads). */
  appendSystemPrompt?: string;
  /** Extra environment for the agent's tool commands. The worker's own environment is NOT inherited. */
  env?: Record<string, string>;
}

/** Opaque data an adapter needs to resume a session later, possibly from a new process. JSON-serializable. */
export type ResumeHandle = { agent: AgentKind; sessionId: string; [k: string]: JsonValue };

export type AgentEvent =
  | { type: "session_started"; handle: ResumeHandle; model?: string }
  /**
   * All the text of one completed assistant message (its text blocks joined; no streaming deltas in v0),
   * emitted before that message's tool_call events. A turn with several assistant messages produces several of
   * these, interleaved with the tool calls and results.
   */
  | { type: "assistant_text"; text: string }
  | { type: "tool_call"; callId: string; name: string; input: JsonValue }
  | { type: "tool_result"; callId: string; isError: boolean; output: string }
  /**
   * The agent asked the owner something. The run then settles with status "waiting": the session is saved and
   * the process can exit. The answer is delivered with AgentAdapter.resume(handle, ws, { answer }).
   */
  | { type: "question"; questionId: string; text: string; options?: string[] }
  | { type: "usage"; inputTokens: number; outputTokens: number; costUsd?: number }
  | { type: "error"; message: string }
  /** Always the last event of a run. */
  | { type: "settled"; status: RunStatus; summary?: string };

export type RunStatus = "completed" | "waiting" | "aborted" | "failed";

/** Every event a run emits, with an id made with the event, so a consumer can store it at most once. */
export interface AgentEventEnvelope {
  /** UUID v7, made where the event is made; compared for equality only. */
  id: string;
  /** ISO-8601. */
  ts: string;
  event: AgentEvent;
}

/** What a run hands back to its caller (the bot, later). Mirrors tin's subagent result model. */
export interface ResultEnvelope {
  agent: AgentKind;
  taskId: string;
  status: RunStatus;
  summary: string;
  usage: { inputTokens: number; outputTokens: number; costUsd?: number };
  handle: ResumeHandle;
  /** Set when status is "waiting". */
  question?: { questionId: string; text: string; options?: string[] };
}

export type ResumeInput = { answer: { questionId: string; text: string } } | { prompt: string };

export interface AgentRun {
  /** Single-consumer stream; ends after the "settled" event. */
  events: AsyncIterable<AgentEventEnvelope>;
  /** Inject guidance into the running session. Rejects if the run already settled. */
  steer(text: string): Promise<void>;
  /** Stop the run; it settles with status "aborted". Idempotent. */
  abort(): Promise<void>;
  /** Resolves once the run settles. Never rejects: failures become status "failed". */
  result(): Promise<ResultEnvelope>;
}

export interface AgentAdapter {
  readonly kind: AgentKind;
  start(spec: SessionSpec, ws: Workspace): AgentRun;
  /** Continue a saved session (after a question, a crash, or a SIGKILL) in the same workspace. */
  resume(handle: ResumeHandle, spec: SessionSpec, ws: Workspace, input?: ResumeInput): AgentRun;
}
