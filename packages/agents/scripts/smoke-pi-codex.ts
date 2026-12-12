import { createAgentSession, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create();
const available = (await modelRuntime.getAvailable()).filter((m) => m.provider === "openai-codex");
console.log("openai-codex models:", available.map((m) => m.id).join(", "));
const model = available.find((m) => m.id === (process.env.PI_MODEL ?? "gpt-6.2-sol"));
if (!model) throw new Error("no openai-codex model available");
console.log("using", `${model.provider}/${model.id}`);

const { session } = await createAgentSession({
  model, modelRuntime, thinkingLevel: "low",
  sessionManager: SessionManager.inMemory(), noTools: "all", cwd: process.cwd(),
});
const types = new Map<string, number>();
session.subscribe((e) => types.set(e.type, (types.get(e.type) ?? 0) + 1));
try {
  await session.prompt("Reply with exactly the word: pong");
  console.log("reply:", JSON.stringify(session.getLastAssistantText()));
  console.log("events:", Object.fromEntries(types));
} finally {
  session.dispose();
}
