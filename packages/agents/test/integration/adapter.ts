import type { Workspace } from "@nirvana/workspace";
import {
  isSessionStored,
  readTranscript,
  sessionWrittenAt,
  type AgentAdapter,
  type AgentKind,
  type AgentSessionId,
  type QuestionId,
  type Transcript,
} from "../../src/index.ts";

export type ChildSpec = {
  role: "job" | "publishing";
  workspace: Workspace;
  env: Record<string, string>;
  input:
    | { prompt: string }
    | { sessionId: AgentSessionId; transcript?: Transcript; reply?: { questionId: QuestionId; text: string }; steer?: string };
};

export type Factory = (options: Pick<ChildSpec, "role" | "env" | "workspace">) => AgentAdapter;

/** Export the factory as default from `entry`: each run, including recovery, starts in a fresh process. */
export type AcceptanceAdapter = {
  name: string;
  storage: AgentKind;
  entry: string;
  default: Factory;
  credentials(root: string, endpoint?: string): Promise<Record<string, string>>;
  isModelNotice?(line: string): boolean;
  readTranscript(id: AgentSessionId, ws: Workspace): Promise<Transcript | null>;
  isSessionStored(id: AgentSessionId, ws: Workspace): Promise<boolean>;
  sessionWrittenAt(id: AgentSessionId, ws: Workspace): Promise<number>;
  replyDeliveries(transcript: Transcript, receipt: string): number;
  /** Independent evidence for partial forks and per-turn usage, in conversation order. */
  turns(transcript: Transcript): { id: string; inputTokens: number; outputTokens: number }[];
  questionTool: string;
  freeText: boolean;
  progress: "tool_output" | "tool_running";
};

export function sessions(kind: AgentKind) {
  return {
    storage: kind,
    readTranscript: (id: AgentSessionId, ws: Workspace) => readTranscript(kind, id, ws),
    isSessionStored: (id: AgentSessionId, ws: Workspace) => isSessionStored(kind, id, ws),
    sessionWrittenAt: (id: AgentSessionId, ws: Workspace) => sessionWrittenAt(kind, id, ws),
    replyDeliveries(transcript: Transcript, receipt: string) {
      // Claude stores the question result and Pi the reply as user content. Metadata and assistant echoes aren't deliveries.
      let count = 0;
      for (const [name, text] of Object.entries(transcript)) {
        if (!name.endsWith(".jsonl")) continue;
        for (const line of text.split("\n")) {
          if (!line.includes(receipt)) continue;
          const { message }: { message?: { role: string; content?: string | object[] } } = JSON.parse(line);
          if (message?.role === "user" && JSON.stringify(message.content ?? "").includes(receipt)) count++;
        }
      }
      return count;
    },
  };
}

export const model = process.env.NIRVANA_IT_MODEL ?? "~deepseek/deepseek-flash-latest";

export function openRouterKey() {
  const key = process.env.OPENROUTER_API_KEY;
  if (!key) throw new Error("Live tests require OPENROUTER_API_KEY");
  return key;
}
