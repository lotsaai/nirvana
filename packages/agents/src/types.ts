import type { ExecutionId, Workspace } from "@nirvana/workspace";

/** From the harness. The first two have the same brands as in the control plane's contract. */
export type AgentSessionId = string & { readonly __brand: "AgentSessionId" };
export type QuestionId = string & { readonly __brand: "QuestionId" };
export type CallId = string & { readonly __brand: "CallId" };

/** Any JSON value: a tool input is JSON that the model produced. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };
export type ToolInput = { readonly __brand: "ToolInput"; [key: string]: JsonValue };

export type AgentKind = "claude" | "pi";

interface CommonAgentOptions {
  /** Environment of the agent and its tool commands, besides the allowlisted variables of this process. */
  readonly env?: Record<string, string>;
  readonly appendSystemPrompt?: string;
  /** Pi's session root; Claude Code uses its configured projects directory. */
  readonly sessionDir?: string;
}

export type AgentOptions = CommonAgentOptions &
  (
    | {
        readonly publishing?: false;
        /** Claude Code model id or Pi's provider/model-id. */
        readonly model?: string;
        readonly thinkingEffort?: string;
        readonly workExecution?: never;
      }
    | {
        /** The agent only reads files and changes history through `version_control`. */
        readonly publishing: true;
        readonly workExecution: ExecutionId;
        readonly model?: never;
        readonly thinkingEffort?: never;
      }
  );

export type SessionSpec = {
  /** The first user message. */
  prompt: string;
};

export type Usage = { inputTokens: number; outputTokens: number; costUsd?: number };

/** What the harness reports about itself. Only `output`, a part of a message, and `tool_output` are new output of the agent. */
export type AgentStatus =
  | { status: "session_started"; sessionId: AgentSessionId; model?: string }
  | { status: "running" | "idle" | "requires_action" | "output" }
  | { status: "retrying"; attempt: number; message: string }
  | { status: "tool_running"; callId: CallId; seconds: number }
  | { status: "tool_output"; callId: CallId };

export interface QuestionItem {
  readonly text: string;
  readonly options?: readonly string[];
}

/** A run ends with its `question` or its `result`, which is the last event. */
export type AgentEvent =
  /** The whole text of one message of the agent. */
  | { type: "message"; text: string }
  | { type: "tool_call"; callId: CallId; name: string; input: ToolInput }
  | { type: "tool_result"; callId: CallId; isError: boolean; output: string }
  | { type: "question"; questionId: QuestionId; questions: readonly QuestionItem[] }
  /** Since the preceding `usage` event. */
  | ({ type: "usage" } & Usage)
  | ({ type: "status" } & AgentStatus)
  | { type: "result"; outcome: "completed" | "failed" | "aborted"; summary: string };

/** The session files of the harness: the text of each by its name. */
export type Transcript = { [name: string]: string };
export type TranscriptInput = { readonly [name: string]: string | Uint8Array };

/** One adapter drives one run of one agent session (docs/design/v0.md, 5.12). A run starts when its events are read. */
export interface AgentAdapter {
  start(spec: SessionSpec, ws: Workspace): AsyncIterable<AgentEvent>;
  /** A session that already continued in the workspace is not replaced by the transcript. */
  resume(sdkSessionId: AgentSessionId, ws: Workspace, transcript?: TranscriptInput): AsyncIterable<AgentEvent>;
  /** The id of the new agent session, which holds the history up to and including `atMessage`. */
  fork(sdkSessionId: AgentSessionId, atMessage?: string): Promise<AgentSessionId>;
  /** Before the events of a `resume` are read, this is the message that the agent session continues with. */
  steer(msg: string): Promise<void>;
  /** Called before the events of the `resume` are read. Does nothing if the session already contains the reply. */
  answer(questionId: QuestionId, reply: string): Promise<void>;
  abort(): Promise<void>;
}
