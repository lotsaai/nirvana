// Child process of agents.integration.test.ts: one run of an agent, one JSON line per event.
import type { Workspace } from "@nirvana/workspace";
import { createAgent, type AgentKind, type AgentSessionId, type QuestionId, type Transcript } from "../../src/index.ts";

export type ChildArgs = {
  kind: AgentKind;
  ws: Workspace;
  prompt?: string;
  resume?: { sessionId: AgentSessionId; transcript?: Transcript; reply?: { questionId: QuestionId; text: string } };
};

const { kind, ws, prompt = "", resume } = JSON.parse(process.argv[2] ?? "") as ChildArgs;
const agent = createAgent(kind, { env: { ANTHROPIC_MODEL: process.env.NIRVANA_IT_CLAUDE_MODEL ?? "claude-haiku-4-5" } });
const events = resume ? agent.resume(resume.sessionId, ws, resume.transcript) : agent.start({ prompt }, ws);
if (resume?.reply) await agent.answer(resume.reply.questionId, resume.reply.text);
for await (const event of events) console.log(JSON.stringify(event));
process.exit(0);
