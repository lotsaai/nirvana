import { join } from "node:path";
import { createAgent, type Transcript } from "../../src/index.ts";
import { model, openRouterKey, sessions, type Factory } from "./adapter.ts";

export const name = "pi";
export const entry = import.meta.path;
export const questionTool = "ask_owner";
export const progress = "tool_output";
export const freeText = true;
export const { storage, readTranscript, sessionWrittenAt, isSessionStored, replyDeliveries } = sessions(name);

export async function credentials(root: string, endpoint?: string): Promise<Record<string, string>> {
  if (!endpoint) return { OPENROUTER_API_KEY: openRouterKey(), NIRVANA_IT_MODEL: model };
  const isolated = join(root, "fault-provider");
  await Bun.write(join(isolated, "models.json"), JSON.stringify({ providers: { openrouter: { baseUrl: endpoint } } }));
  await Bun.write(join(isolated, "settings.json"), JSON.stringify({ retry: { maxRetries: 2, baseDelayMs: 10 } }));
  return { OPENROUTER_API_KEY: "local-only", PI_CODING_AGENT_DIR: isolated, NIRVANA_IT_MODEL: model };
}

const create: Factory = ({ role, env }) => createAgent(name, { model: `openrouter/${model}`, publishing: role === "publishing", env });
export default create;

export function turns(transcript: Transcript) {
  const messages = [];
  for (const line of Object.values(transcript).join("\n").split("\n")) {
    if (!line.trim()) continue;
    const entry: {
      id: string;
      message?: {
        role: string;
        usage?: {
          input: number;
          output: number;
          cacheRead: number;
          cacheWrite: number;
        };
      };
    } = JSON.parse(line);
    if (entry.message?.role !== "assistant" || !entry.message.usage) continue;
    const u = entry.message.usage;
    if (!entry.id) throw new Error("missing assistant message id");
    messages.push({ id: entry.id, inputTokens: u.input + u.cacheRead + u.cacheWrite, outputTokens: u.output });
  }
  return messages;
}
