import { rejects, strictEqual } from "node:assert";
import type { AgentAdapter } from "../../src/index.ts";
import type { ChildSpec, Factory } from "./adapter.ts";

export type Probe = {
  fork?: true | string;
  onToolCall?: { steer: string };
  interrupt?: "before-start" | "restoring" | { progressOf: string };
};

/** Queue the reply before recovery instructions, both before reading the first event. */
async function beginRun(agent: AgentAdapter, { input, workspace }: Pick<ChildSpec, "input" | "workspace">) {
  if ("prompt" in input) return agent.start(input, workspace);
  const events = agent.resume(input.sessionId, workspace, input.transcript);
  if (input.reply) await agent.answer(input.reply.questionId, input.reply.text);
  if (input.steer) await agent.steer(input.steer);
  return events;
}

const {
  entry,
  spec,
  probe,
}: {
  entry: string;
  spec: Pick<ChildSpec, "role" | "workspace" | "env" | "input">;
  probe: Probe;
} = await Bun.stdin.json();
// The acceptance candidate is selected by the parent test, not the production registry.
const { default: create }: { default: Factory } = await import(entry);
const agent = create(spec);
process.on("SIGTERM", () => void agent.abort());
const { input } = spec;
if (probe.fork && "sessionId" in input) {
  input.sessionId = await agent.fork(input.sessionId, probe.fork === true ? undefined : probe.fork);
}
const events = await beginRun(agent, spec);
if (probe.interrupt === "before-start") await agent.abort();
if (probe.interrupt === "restoring") {
  void events[Symbol.asyncIterator]().next();
  process.kill(process.pid, "SIGKILL");
}
let interrupted = false;
let interruptCall: string | undefined;
for await (const event of events) {
  if ("sessionId" in input && event.type === "status" && event.status === "session_started") strictEqual(event.sessionId, input.sessionId);
  if (event.type === "question") await rejects(agent.answer(event.questionId, "late"));
  if (!interrupted && probe.onToolCall && event.type === "tool_call") {
    await agent.steer(probe.onToolCall.steer);
    interrupted = true;
  }
  console.log(JSON.stringify(event));
  if (interrupted) continue;
  if (
    event.type === "tool_call" &&
    typeof probe.interrupt === "object" &&
    JSON.stringify(event.input).includes(probe.interrupt.progressOf)
  ) {
    interruptCall = event.callId;
  }
  if (
    interruptCall &&
    event.type === "status" &&
    (event.status === "tool_running" || event.status === "tool_output") &&
    event.callId === interruptCall
  ) {
    interrupted = true;
    await agent.abort();
  }
}
if (probe.interrupt === "before-start") {
  await agent.abort();
  await rejects(async () => {
    const second = await beginRun(agent, spec);
    await second[Symbol.asyncIterator]().next();
  });
}
process.exit(0);
