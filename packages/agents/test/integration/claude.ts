import { createAgent, type JsonValue, type Transcript } from "../../src/index.ts";
import { model, openRouterKey, sessions, type Factory } from "./adapter.ts";

export const name = "claude";
export const entry = import.meta.path;
export const questionTool = "AskUserQuestion";
export const progress = "tool_running";
export const freeText = false;
export const { storage, readTranscript, sessionWrittenAt, isSessionStored, replyDeliveries } = sessions(name);

export function isModelNotice(line: string): boolean {
  const prefix = "[claude-code:unrecognized_model] ";
  if (!line.startsWith(prefix)) return false;
  const notice: JsonValue = JSON.parse(line.slice(prefix.length));
  return (
    typeof notice === "object" &&
    notice !== null &&
    !Array.isArray(notice) &&
    (notice.model === model || notice.model === `${model}[1m]`) &&
    typeof notice.query_source === "string" &&
    notice.query_source.length > 0
  );
}

export async function credentials(_root: string, endpoint?: string) {
  return {
    NIRVANA_IT_MODEL: model,
    ANTHROPIC_BASE_URL: endpoint ?? "https://openrouter.ai/api",
    ANTHROPIC_AUTH_TOKEN: endpoint ? "local-only" : openRouterKey(),
    ...(endpoint ? { CLAUDE_CODE_MAX_RETRIES: "2" } : {}),
  };
}

const create: Factory = ({ role, env, workspace }) =>
  createAgent(name, {
    ...(role === "publishing" ? { publishing: true, workExecution: workspace.executionId } : { model }),
    env: {
      ...env,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL ?? "",
      ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN ?? "",
      ...(process.env.CLAUDE_CODE_MAX_RETRIES ? { CLAUDE_CODE_MAX_RETRIES: process.env.CLAUDE_CODE_MAX_RETRIES } : {}),
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
    },
  });
export default create;

export function turns(transcript: Transcript) {
  // Claude can store several content blocks for the same model message.
  const messages = new Map<string, { id: string; inputTokens: number; outputTokens: number }>();
  for (const line of Object.values(transcript).join("\n").split("\n")) {
    if (!line.trim()) continue;
    const entry: {
      uuid: string;
      message?: {
        id: string;
        role: string;
        usage?: {
          input_tokens: number;
          output_tokens: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
      };
    } = JSON.parse(line);
    if (entry.message?.role !== "assistant" || !entry.message.usage) continue;
    const u = entry.message.usage;
    if (!entry.message.id || !entry.uuid) throw new Error("missing assistant message id");
    messages.set(entry.message.id, {
      id: entry.uuid,
      inputTokens: u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
      outputTokens: u.output_tokens,
    });
  }
  return [...messages.values()];
}
