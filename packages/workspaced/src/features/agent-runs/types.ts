import type { AgentEvent, AgentKind, Transcript, AgentSessionId, QuestionId } from "@nirvana/agents";
import type { Workspace } from "@nirvana/workspace";

export type Reply = { questionId: QuestionId; text: string };

/** What the agent begins with: a prompt, or the session of a question and its reply. */
export type Begin = { prompt: string } | { sessionId: AgentSessionId; transcript: Transcript; reply: Reply };

export type ChildSpec = {
  agent: AgentKind;
  workspace: Workspace;
  env: Record<string, string>;
  input: { prompt: string } | { sessionId: AgentSessionId; transcript?: Transcript; reply?: Reply; steer?: string };
  /** For tests: a module whose default export makes the agent. */
  testAgent?: string;
};

export type LoggedEvent = { at: number; event: AgentEvent };
