import { renderQuestions } from "@nirvana/wire";
import type { AgentEvent, JobStartedParams } from "@nirvana/wire";
import { MAX_DELAY, unlessAborted } from "../../lib/timing.ts";
import { LeaseLost } from "../leases";
import { JournalFailure, saveRecord } from "./persistence.ts";
import { requirePublishable } from "./result.ts";
import type { AgentEnd, AgentRuns, AgentTask, Execution, JobRun, PublishingRun, RunRecord, RunRef } from "./types.ts";

const MAX_RESUMES = 5;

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

/** Only the job agent gets the settings of the job (docs/design/v0.md, 5.9). */
function requestOf({ record }: Execution, runs: AgentRuns, task: AgentTask): JobRun | PublishingRun {
  const { grant, agent } = record;
  const { job, resume, execution_id: execution } = grant;
  const session = runs.sessionId ?? (task.role === "job" ? resume?.agent_session_id : undefined);
  const common = { execution, agent, ...(session !== undefined && { session }), ...(runs.steer !== null && { steer: runs.steer }) };
  if (task.role === "publishing") {
    return { ...common, role: "publishing", prompt: task.prompt, workExecution: task.work, branch: task.branch };
  }
  return {
    ...common,
    role: "job",
    prompt: job.prompt,
    ...(job.model !== null && { model: job.model }),
    ...(job.thinking_effort !== null && { thinkingEffort: job.thinking_effort }),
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

/** Waits until nothing new has come from the agent, or from one of its tool calls, for `idle` milliseconds. */
async function untilHung({ effects }: Execution, run: RunRef, activity: Activity, idle: number, over: AbortSignal): Promise<Hang | null> {
  const { time, environment } = effects;
  while (!over.aborted) {
    const now = time.now().getTime();
    const hung = activity.tools.entries().find(([, { last }]) => now - last >= idle);
    if (hung) {
      const [id, { name }] = hung;
      const silence = `The tool call ${name} (${id}) gave no output for ${idle / 1000} seconds, so it was stopped as hung.`;
      return { steer: `${silence} Go on with the work, and do not repeat the call as it was.` };
    }
    const last = Math.max(activity.last, now - activity.last >= idle ? await environment.lastWrite(run) : 0);
    if (now - last >= idle) return { steer: null };
    const next = Math.min(last, ...activity.tools.values().map((tool) => tool.last)) + idle;
    const deadline = Promise.withResolvers<null>();
    const cancel = time.after(Math.min(Math.max(next - now, 1), MAX_DELAY) / 1000, () => deadline.resolve(null));
    await unlessAborted(deadline.promise, over);
    cancel();
  }
  return null;
}

/** Stops the runs that the record still has, whichever worker started them, and takes them out of it. */
export async function stopRuns(execution: Execution): Promise<void> {
  const { record, effects } = execution;
  for (const field of ["jobRun", "publishingRun"] as const) {
    const run = record[field];
    if (!run) continue;
    await effects.environment.stop(run.ref);
    // Whoever has stopped it in the meantime has taken it out too.
    if (record[field] !== run) continue;
    record[field] = null;
    await saveRecord(execution);
  }
}

/** Reserves a run, and has it in the journal before anything of it can start. */
async function reserve(execution: Execution, runs: AgentRuns, task: AgentTask): Promise<RunRecord> {
  const { record, effects } = execution;
  const run: RunRecord = { ref: await effects.environment.reserve(requestOf(execution, runs, task)), stopReason: null };
  runs.isStarted = true;
  record[task.role === "job" ? "jobRun" : "publishingRun"] = run;
  try {
    await saveRecord(execution);
  } catch (error) {
    // No journal names it, so nobody else would.
    await effects.environment.stop(run.ref).catch((cleanup: Error) => {
      throw new JournalFailure("a run was neither recorded nor stopped", { cause: new AggregateError([error, cleanup]) });
    });
    throw error;
  }
  return run;
}

/** Runs the agent once, until it has ended or is stopped, and leaves nothing of it. */
async function runOnce(
  execution: Execution,
  runs: AgentRuns,
  task: AgentTask,
  interrupted: AbortSignal,
  onSession: () => Promise<void>,
): Promise<"ended" | "hung"> {
  const { record, effects, lease, stopping } = execution;
  const { environment, time } = effects;
  const field = task.role === "job" ? "jobRun" : "publishingRun";
  const wasStarted = runs.isStarted;
  const run = await reserve(execution, runs, task);
  // Without a pause between this and the start, so that a worker that stops in the meantime does not miss the agent.
  if (interrupted.aborted) {
    runs.isStarted = wasStarted;
    await stopRuns(execution);
    return "ended";
  }

  const activity: Activity = { last: time.now().getTime(), tools: new Map() };
  const over = new AbortController();
  let hasHung = false;
  const isStopped = () => hasHung || interrupted.aborted;
  const finish = async (end: AgentEnd): Promise<void> => {
    runs.end = end;
    run.stopReason ??= "outcome";
    await saveRecord(execution);
    over.abort();
  };
  const progress = async (): Promise<void> => {
    activity.last = time.now().getTime();
    if (runs.resumes === 0 && runs.steer === null) return;
    runs.resumes = 0;
    runs.steer = null;
    await saveRecord(execution);
  };
  const handle = async (event: AgentEvent): Promise<void> => {
    switch (event.type) {
      case "status": {
        if (event.status === "session_started") {
          runs.sessionId = event.session_id;
          await onSession();
        }
        const tool = event.status === "tool_output" ? activity.tools.get(event.call_id) : undefined;
        // That a tool is still running is nothing new.
        if (tool) tool.last = activity.last = time.now().getTime();
        return;
      }
      case "message":
        runs.lastMessage = event.text;
        return progress();
      case "tool_call":
        activity.tools.set(event.call_id, { name: event.name, last: time.now().getTime() });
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
        if (event.outcome === "completed" || (event.outcome === "error" && !isStopped())) await finish(endOf(event, execution, runs));
        return;
    }
  };
  const read = async (): Promise<void> => {
    const events = environment.begin(run.ref)[Symbol.asyncIterator]();
    while (!runs.end) {
      const next = await events.next().catch((error: Error) => error);
      if (next instanceof Error) {
        if (!isStopped()) await finish(failed(`the agent broke its contract: ${next.message}`));
        return;
      }
      if (next.done) return;
      await handle(next.value);
    }
  };
  /** Resolves to what has kept the worker from handling an event, which says nothing about the agent. */
  const reading = read().then(
    () => null,
    (error: Error) => error,
  );

  const hang = await Promise.race([
    untilHung(execution, run.ref, activity, record.grant.job.idle_timeout * 1000, over.signal),
    unlessAborted(
      reading.then(() => null),
      AbortSignal.any([interrupted, over.signal]),
    ),
  ]);
  hasHung = hang !== null;
  over.abort();
  if (!run.stopReason) {
    if (hang) run.stopReason = "hung";
    else if (lease.lost.aborted) run.stopReason = "lost";
    else if (stopping.aborted) run.stopReason = "stopping";
    else run.stopReason = interrupted.aborted ? "cancelled" : "ended";
    if (hang?.steer) runs.steer = hang.steer;
    await saveRecord(execution);
    if (hang?.steer) await environment.abort(run.ref);
  }
  await environment.stop(run.ref);
  // What it reported before the stop took effect still counts.
  const problem = await reading;
  if (problem) throw problem;
  if (record[field] === run) {
    record[field] = null;
    await saveRecord(execution);
  }
  if (!runs.end && !isStopped()) effects.log("warning", "The agent has ended without an outcome");
  return hang ? "hung" : "ended";
}

/** The report of the start, which has the same key however often it is made. */
function startedParams({ record }: Execution, sessionId: string): JobStartedParams {
  const { grant, keys, agent, workspace } = record;
  if (!workspace) throw new Error("the execution has no workspace");
  const { execution_id, lease_id } = grant;
  return { key: keys.started, execution_id, lease_id, agent, agent_session_id: sessionId, workspace };
}

async function reportStarted(execution: Execution, params: JobStartedParams): Promise<void> {
  const { lease, record } = execution;
  const { status } = await lease.report("job_started", params);
  record.isReported = true;
  record.unanswered = null;
  await saveRecord(execution);
  if (status === "cancelling") lease.cancel();
}

/**
 * Runs an agent until its session has an outcome, and resumes it as often as that takes and is allowed. Null when the job
 * was cancelled before. Rejects with LeaseLost.
 */
export async function runAgent(execution: Execution, runs: AgentRuns, task: AgentTask): Promise<AgentEnd | null> {
  const { lease, stopping, record } = execution;
  const isJob = task.role === "job";
  // A cancel is for the work, and not for its publication.
  const interrupted = AbortSignal.any([lease.lost, stopping, ...(isJob ? [lease.cancelled] : [])]);
  /** One at most. */
  const reports: Promise<void>[] = [];
  const sendStarted = (): void => {
    if (record.unanswered?.method !== "job_started" || reports.length > 0) return;
    const report = reportStarted(execution, record.unanswered.params);
    // It is waited for below.
    report.catch(() => {});
    reports.push(report);
  };
  const onSession = async (): Promise<void> => {
    if (isJob && runs.sessionId !== null && !record.isReported) {
      record.unanswered = { method: "job_started", params: startedParams(execution, runs.sessionId) };
    }
    await saveRecord(execution);
    sendStarted();
  };
  // What a restarted worker has not heard an answer to goes before any claim.
  sendStarted();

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
    if (runs.end) await saveRecord(execution);
    else isHung = (await runOnce(execution, runs, task, interrupted, onSession)) === "hung";
  }
  if (lease.lost.aborted) throw new LeaseLost();
  // Every report is answered before the next one is sent.
  await Promise.all(reports);
  return runs.end;
}
