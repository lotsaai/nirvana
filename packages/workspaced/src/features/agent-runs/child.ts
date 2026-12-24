import { closeSync, linkSync, openSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createAgent, type AgentAdapter } from "@nirvana/agents";
import { CHILD_PID_FILE, readProcStat } from "../processes";
import { EVENTS_FILE, SPEC_FILE } from "./files.ts";
import type { ChildSpec, LoggedEvent } from "./types.ts";

// The process of one run: `child.ts <run directory>`, the leader of its own process group. It writes the agent's events
// to a file, so a restart of the daemon does not disturb it.

/** Appears whole or not at all, and only once: a second child of the same run does nothing. */
function publishIdentity(dir: string): boolean {
  const stat = readProcStat(process.pid);
  if (!stat || stat.pgrp !== process.pid) throw new Error("not the leader of a process group");
  const tmp = join(dir, `${CHILD_PID_FILE}.${process.pid}`);
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, pgid: stat.pgrp, pid_start: stat.start }), { mode: 0o600 });
  try {
    linkSync(tmp, join(dir, CHILD_PID_FILE));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    unlinkSync(tmp);
  }
}

async function loadAgent(spec: ChildSpec): Promise<AgentAdapter> {
  if (!spec.testAgent) return createAgent(spec.agent, { env: spec.env });
  const { default: create } = (await import(spec.testAgent)) as { default: () => AgentAdapter };
  return create();
}

const dir = process.argv[2];
if (!dir) throw new Error("usage: child.ts <run directory>");
if (publishIdentity(dir)) {
  const log = openSync(join(dir, EVENTS_FILE), "a", 0o600);
  const write = (event: LoggedEvent["event"]) => writeSync(log, `${JSON.stringify({ at: Date.now(), event } satisfies LoggedEvent)}\n`);
  try {
    const spec = (await Bun.file(join(dir, SPEC_FILE)).json()) as ChildSpec;
    const agent = await loadAgent(spec);
    process.on("SIGTERM", () => void agent.abort());
    const events =
      "prompt" in spec.input
        ? agent.start(spec.input, spec.workspace)
        : agent.resume(spec.input.sessionId, spec.workspace, spec.input.transcript);
    if ("sessionId" in spec.input) {
      if (spec.input.reply) await agent.answer(spec.input.reply.questionId, spec.input.reply.text);
      if (spec.input.steer) await agent.steer(spec.input.steer);
    }
    for await (const event of events) write(event);
  } catch (e) {
    write({ type: "result", outcome: "failed", summary: `the agent could not be run: ${e instanceof Error ? e.message : String(e)}` });
  }
  closeSync(log);
}
process.exit(0);
