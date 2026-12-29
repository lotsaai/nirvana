import { mkdirSync, statSync } from "node:fs";
import { identifyLeader, LAUNCH_OPTIONS, launch, release, stopIdentified, stopMarked } from "@nirvana/juggler";
import { encodeDef, parseAgentEvent, renderQuestions } from "@nirvana/wire";
import type { AgentCommand, AgentEvent, AgentRunCommand, ExecutionId } from "@nirvana/wire";
import { MAX_DELAY, unlessAborted } from "../../lib/timing.ts";
import { LeaseLost } from "../leases";
import { saveRecord, sessionFolder } from "./persistence.ts";
import { requirePublishable } from "./result.ts";
import type { AgentEnd, AgentRuns, AgentTask, Execution } from "./types.ts";

const MAX_RESUMES = 5;
const ABORT_GRACE_MS = 2000;

const failed = (reason: string): AgentEnd => ({ kind: "failed", reason });

/** What has last come from an agent, in milliseconds since the epoch. */
interface Activity {
  last: number;
  readonly tools: Map<string, { readonly name: string; last: number }>;
}

interface Hang {
  /** What the next run is told, when it was a tool call that hung. */
  readonly steer: string | null;
}

function commandOf({ record }: Execution, runs: AgentRuns, task: AgentTask, workspace: string, sessionDir: string): AgentRunCommand {
  const { grant, agent } = record;
  const { job, resume } = grant;
  const common = { type: "run", agent, execution_id: grant.execution_id, workspace, session_dir: sessionDir } as const;
  const sessionId = runs.sessionId ?? (task.role === "job" ? resume?.agent_session_id : undefined);
  const mode = sessionId === undefined ? ({ mode: "start" } as const) : ({ mode: "resume", session_id: sessionId } as const);
  if (task.role === "publishing") {
    return { ...common, ...mode, role: "publishing", prompt: task.prompt, work_execution_id: task.work, branch: task.branch };
  }
  return {
    ...common,
    ...mode,
    role: "job",
    prompt: job.prompt,
    ...(job.model !== null && { model: job.model }),
    ...(job.thinking_effort !== null && { thinking_effort: job.thinking_effort }),
    // On every run: a session that has the reply already ignores it.
    ...(resume && { reply: { question_id: resume.question.id, reply_id: resume.reply.id, text: resume.reply.text } }),
  };
}

function endOf(event: Extract<AgentEvent, { readonly type: "question" | "result" }>, execution: Execution, runs: AgentRuns): AgentEnd {
  const { grant, agent } = execution.record;
  if (event.type === "result" && event.outcome === "error") {
    const { model } = grant.job;
    const isRefused = runs === execution.record.job && runs.sessionId === null && model !== null;
    const reason = isRefused ? `${agent} did not start with the model ${model}: ${event.error}` : event.error;
    return failed(reason);
  }
  if (runs.sessionId === null) return failed("the agent has ended without an agent session");
  const end: AgentEnd =
    event.type === "question"
      ? { kind: "question", id: event.question_id, text: renderQuestions(event.questions) }
      : { kind: "completed", summary: event.summary };
  if (end.kind === "question" && end.text === "") return failed("the agent asked an empty question");
  if (runs !== execution.record.job) return end;
  try {
    requirePublishable(execution.record, end, { commit: null, message: event.type === "result" ? event.summary : "" });
    return end;
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}

async function lastWrite(dir: string): Promise<number> {
  let last = 0;
  for await (const path of new Bun.Glob("**/*").scan({ cwd: dir, dot: true, absolute: true })) {
    last = Math.max(last, statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
  }
  return last;
}

/** Waits until nothing new has come from the agent, or from one of its tool calls, for `idle` milliseconds. */
async function untilHung(activity: Activity, idle: number, sessionDir: string, over: AbortSignal): Promise<Hang | null> {
  while (!over.aborted) {
    const now = Date.now();
    const hung = activity.tools.entries().find(([, { last }]) => now - last >= idle);
    if (hung) {
      const [id, { name }] = hung;
      const silence = `The tool call ${name} (${id}) gave no output for ${idle / 1000} seconds, so it was stopped as hung.`;
      return { steer: `${silence} Go on with the work, and do not repeat the call as it was.` };
    }
    const last = Math.max(activity.last, now - activity.last >= idle ? await lastWrite(sessionDir) : 0);
    if (now - last >= idle) return { steer: null };
    const next = Math.min(last, ...activity.tools.values().map((tool) => tool.last)) + idle;
    await unlessAborted(Bun.sleep(Math.min(Math.max(next - now, 1), MAX_DELAY)), over);
  }
  return null;
}

async function readEvents(output: ReadableStream<Uint8Array>, handle: (event: AgentEvent) => void): Promise<void> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of output) {
    const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
    // Without its line break, the last one was cut off, or goes on in the next chunk.
    rest = lines.pop() ?? "";
    for (const line of lines) if (line !== "") handle(parseAgentEvent(line));
  }
}

/** The agents that this process has started and not stopped yet. */
const agents = new Map<ExecutionId, Bun.Subprocess>();

/** Whatever was started for the execution has ended when this returns, also what an earlier daemon has started. */
export async function stopExecution(execution: Pick<Execution, "settings" | "record">): Promise<void> {
  const { record } = execution;
  const { execution_id } = record.grant;
  const agent = agents.get(execution_id);
  if (agent) {
    agent.kill();
    await agent.exited;
    agents.delete(execution_id);
  } else if (record.process) await stopIdentified(record.process);
  await stopMarked("NIRVANA_EXECUTION_ID", execution_id);
  if (!record.process) return;
  record.process = null;
  saveRecord(execution);
}

/** Runs the agent once, until it has ended or is stopped, and leaves no process of it. */
async function runOnce(
  execution: Execution,
  runs: AgentRuns,
  task: AgentTask,
  interrupted: AbortSignal,
  onSession: () => void,
): Promise<"ended" | "hung"> {
  const { settings, record } = execution;
  if (!record.workspace) throw new Error("the execution has no workspace");
  const { path } = record.workspace;
  const sessionDir = sessionFolder(execution, task.role);
  // Without a pause before the start, so that a worker that stops in the meantime does not miss the agent.
  mkdirSync(sessionDir, { recursive: true });

  const { agentBin } = settings;
  if (!Bun.which(agentBin)) throw new Error(`the agent cannot be started: ${agentBin} is not a program`);
  const env = { ...process.env, NIRVANA_EXECUTION_ID: record.grant.execution_id };
  const launched = launch({ command: [agentBin], cwd: path, path: process.env.PATH });
  const child = Bun.spawn(launched, { ...LAUNCH_OPTIONS, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  agents.set(record.grant.execution_id, child);
  record.process = identifyLeader(child.pid);
  saveRecord(execution);
  release(child);
  let sent = Promise.resolve();
  /** Nothing waits for this: an agent that lives and does not read blocks it, until it is found to hang and is stopped. */
  const send = (command: AgentCommand): void => {
    sent = sent
      .then(async () => {
        await child.stdin.write(`${encodeDef("AgentCommand", command)}\n`);
        await child.stdin.flush();
      })
      // An agent that has ended does not read. Its exit says so.
      .catch((error: Error) => console.warn("The agent does not read:", error.message));
  };

  const activity: Activity = { last: Date.now(), tools: new Map() };
  const over = new AbortController();
  let hasHung = false;
  const isStopped = () => hasHung || interrupted.aborted;
  const finish = (end: AgentEnd): void => {
    runs.end = end;
    saveRecord(execution);
    over.abort();
  };
  const progress = (): void => {
    activity.last = Date.now();
    if (runs.resumes === 0 && runs.steer === null) return;
    runs.resumes = 0;
    runs.steer = null;
    saveRecord(execution);
  };
  const handle = (event: AgentEvent): void => {
    if (runs.end) return;
    switch (event.type) {
      case "status": {
        if (event.status === "session_started") {
          runs.sessionId = event.session_id;
          saveRecord(execution);
          onSession();
        }
        const tool = event.status === "tool_output" ? activity.tools.get(event.call_id) : undefined;
        // That a tool is still running is nothing new.
        if (tool) tool.last = activity.last = Date.now();
        return;
      }
      case "message":
        return progress();
      case "tool_call":
        activity.tools.set(event.call_id, { name: event.name, last: Date.now() });
        return progress();
      case "tool_result":
        activity.tools.delete(event.call_id);
        return progress();
      case "usage": {
        const { usage } = runs;
        const cost = event.cost_usd === undefined && usage.cost_usd === undefined ? null : (usage.cost_usd ?? 0) + (event.cost_usd ?? 0);
        runs.usage = {
          input_tokens: usage.input_tokens + event.input_tokens,
          output_tokens: usage.output_tokens + event.output_tokens,
          ...(cost !== null && { cost_usd: cost }),
        };
        return saveRecord(execution);
      }
      case "question":
        return finish(endOf(event, execution, runs));
      case "result":
        // How a run ends that the worker has stopped says nothing about the work, unless the work was done before.
        if (event.outcome === "completed" || (event.outcome === "error" && !isStopped())) finish(endOf(event, execution, runs));
        return;
    }
  };
  const reading = readEvents(child.stdout, handle).catch((error: Error) => {
    if (!runs.end && !isStopped()) finish(failed(`the agent broke its contract: ${error.message}`));
  });

  send(commandOf(execution, runs, task, path, sessionDir));
  if (runs.steer !== null) send({ type: "steer", message: runs.steer });
  const hang = await Promise.race([
    untilHung(activity, record.grant.job.idle_timeout * 1000, sessionDir, over.signal),
    unlessAborted(
      child.exited.then(() => null),
      AbortSignal.any([interrupted, over.signal]),
    ),
  ]);
  hasHung = hang !== null;
  over.abort();
  if (hang?.steer) {
    runs.steer = hang.steer;
    saveRecord(execution);
    send({ type: "abort" });
    await Promise.race([child.exited, Bun.sleep(ABORT_GRACE_MS)]);
  }
  await stopExecution(execution);
  // What it reported before the stop took effect still counts.
  await reading;
  if (!runs.end && !isStopped()) console.warn(`The agent has ended without an outcome: ${child.signalCode ?? `exit ${child.exitCode}`}`);
  return hang ? "hung" : "ended";
}

/** Sends job_started, which a restarted worker may do again: the key is the same. */
async function reportStarted(execution: Execution, sessionId: string): Promise<void> {
  const { lease, record } = execution;
  const { grant, keys, agent, workspace } = record;
  if (record.isReported || !workspace) return;
  const { execution_id, lease_id } = grant;
  const { status } = await lease.report("job_started", {
    key: keys.started,
    execution_id,
    lease_id,
    agent,
    agent_session_id: sessionId,
    workspace,
  });
  record.isReported = true;
  saveRecord(execution);
  if (status === "cancelling") lease.cancel();
}

/**
 * Runs an agent until its session has an outcome, and resumes it as often as that takes and is allowed. Null when the job
 * was cancelled before. Rejects with LeaseLost.
 */
export async function runAgent(execution: Execution, runs: AgentRuns, task: AgentTask): Promise<AgentEnd | null> {
  const { lease, stopping } = execution;
  const isJob = task.role === "job";
  // A cancel is for the work, and not for its publication.
  const interrupted = AbortSignal.any([lease.lost, stopping, ...(isJob ? [lease.cancelled] : [])]);
  let started: Promise<void> | null = null;
  const onSession = (): void => {
    if (!isJob || runs.sessionId === null) return;
    started ??= reportStarted(execution, runs.sessionId);
    started.catch(() => {});
  };
  // The start of a session that is in the record may not have been reported before the restart. It goes before any claim.
  onSession();

  let isHung = false;
  while (!runs.end) {
    // A hung agent is resumed at once. Any other start waits until the worker knows that it has the lease, which a worker
    // that is stopping never does again.
    if (!isHung || stopping.aborted) await lease.confirmed();
    if (interrupted.aborted) break;
    if (runs.isStarted) {
      if (runs.sessionId === null) runs.end = failed("the agent ended before it reported an agent session");
      else if (runs.resumes === MAX_RESUMES) runs.end = failed(`the agent made no progress in ${MAX_RESUMES} resumes in a row`);
      else runs.resumes += 1;
    }
    runs.isStarted = true;
    saveRecord(execution);
    if (!runs.end) isHung = (await runOnce(execution, runs, task, interrupted, onSession)) === "hung";
  }
  if (lease.lost.aborted) throw new LeaseLost();
  // Every report is answered before the next one is sent.
  onSession();
  await started;
  return runs.end;
}
