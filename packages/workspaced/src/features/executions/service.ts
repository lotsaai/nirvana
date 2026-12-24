import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readTranscript, type AgentKind } from "@nirvana/agents";
import type { Result, CommitId, ExecutionId } from "@nirvana/nirvanad/model";
import type { Workspace } from "@nirvana/workspace";
import { executionDir, type WorkspacedConfig } from "../../lib/config.ts";
import { runAgent, stopAgent, type Begin, type RunEnd } from "../agent-runs";
import { packCheckpoint, unpackCheckpoint, type Checkpoint } from "../checkpoints";
import type { Link } from "../control-plane";
import { readPullRequest, type PullRequest } from "../forge";
import {
  deleteExecution,
  findExecution,
  findRun,
  listExecutions,
  openRun,
  resetRun,
  updateExecution,
  updateRun,
  type Execution,
  type Report,
  type Role,
  type Work,
  type WorkerDb,
} from "../record";
import {
  applyDiff,
  branchTip,
  checkpointWorkspace,
  createWorkspace,
  ensureMirror,
  EXECUTION_TRAILER,
  fetchMirror,
  findPublished,
  hasUncommitted,
  headCommit,
  isIn,
  pushCommit,
  removeUnrecorded,
  removeWorkspace,
  workspaceDiff,
} from "../workspaces";
import { describingPrompt, publishingPrompt } from "./prompts.ts";
import { currentPullRequest, markQuestionReady, openPullRequest } from "./publish.ts";

// One job execution from its claim to its result (docs/design/v0.md, 5.9 to 5.11). Every completed step is in the
// record, and a restarted daemon continues after it.

const PUBLISH_RETRIES = 3;
/** A step that keeps failing ends the job execution. */
const STEP_RETRIES = 3;
/** A row holds at most 8 MB. This leaves room for its other columns. */
const MAX_ROW_BYTES = 7_000_000;
/** A question is twice in the row of its result: as the summary and as the question. */
const fits = (text: string, copies: number) => Buffer.byteLength(JSON.stringify(text)) * copies <= MAX_ROW_BYTES;

/** The control plane has given the job to another worker, or refused a report. */
class LeaseLost extends Error {}

export type ExecutionsOptions = {
  config: WorkspacedConfig;
  db: WorkerDb;
  link: Link;
  /** The variables that the harnesses need to sign in. */
  credentials: Record<string, string>;
  log: (message: string) => void;
  /** For tests: modules that make the agents. */
  testAgents?: { [role in Role]: string };
};

export function createExecutions({ config, db, link, credentials, log, testAgents }: ExecutionsOptions) {
  const driving = new Set<ExecutionId>();
  const running = new Map<ExecutionId, { detach: () => Promise<void> }>();
  const dirOf = (id: ExecutionId) => executionDir(config, id);
  const messageOf = (e: Error | string) => (e instanceof Error ? e.message : e);

  function read(id: ExecutionId): Execution {
    const e = findExecution(db, id);
    if (!e) throw new Error(`no job execution ${id} in the record`);
    return e;
  }

  /** Continue only with a confirmed lease, on a connected worker. */
  async function hold(id: ExecutionId): Promise<void> {
    if (!(await link.confirmed(id))) throw new LeaseLost();
  }

  async function report(e: Execution, r: Report): Promise<void> {
    if ((await link.report(e, r)) === "lost") throw new LeaseLost();
  }

  // ---- the workspace

  /** The branch of the job's PR. A job without a PR has one of its own. */
  const branchOf = ({ grant: { job, resume } }: Execution, target: PullRequest | null): string =>
    target?.branch ?? resume?.question.branch ?? `nirvana/${job.id}`;

  const targetOf = async ({ grant: { job } }: Execution) => (job.target_pr ? readPullRequest(job.target_pr) : null);

  async function prepare(e: Execution): Promise<void> {
    const { job, resume } = e.grant;
    const target = await targetOf(e);
    if (target && !target.open) throw new Error(`the PR ${target.url} is not open`);
    const branch = branchOf(e, target);
    const mirror = await ensureMirror(config.checkoutsDir, job.repo);
    await fetchMirror(mirror);
    const tip = await branchTip(mirror, branch);
    if (target && !tip) throw new Error(`the branch ${branch} of the PR ${target.url} is not in ${job.repo}`);
    const baseRef = resume?.question.commit ?? tip ?? job.base_ref;
    if (!baseRef) throw new Error("the job names no base ref");
    const agent = chooseAgent(e);
    const { workspace, base } = await createWorkspace(config, { executionId: e.id, mirror, baseRef, recover: true });
    const named = base.ref ?? (tip && !resume ? `refs/heads/${branch}` : base.commit);
    updateExecution(db, e.id, { workspace: { ...workspace, baseRef: named }, agent, branch, step: "prepared" });
  }

  /**
   * 5.10, Recovery: continue the publication of a lost worker, from its checkpoint and from what is on the forge. The job
   * runs again only if its work was not pushed and cannot be restored.
   */
  async function takeOver(e: Execution): Promise<void> {
    const { publishing: lost, job } = e.grant;
    if (!lost) throw new Error("the job has no publication to complete");
    const archive = await link.downloadCheckpoint(e.id, lost.execution_id);
    if (!archive) throw new LeaseLost();
    if (archive === "missing") return prepare(e);
    const { result, base, diff } = await unpackCheckpoint(archive);
    if (!result || result.end.kind === "failed") return prepare(e);
    const { agent: worked, agent_session_id, end } = result;
    const work: Work = { execution_id: lost.execution_id, agent: worked, agent_session_id, base, end };
    const agent = chooseAgent(e);
    const branch = lost.branch ?? branchOf(e, await targetOf(e));
    const mirror = await ensureMirror(config.checkoutsDir, job.repo);
    await fetchMirror(mirror);
    const tip = await branchTip(mirror, branch);
    const commit = lost.commit ?? (tip && (await findPublished(mirror, tip, lost.execution_id)));
    if (commit && lost.pr) {
      const pr = await readPullRequest(lost.pr);
      const known = updateExecution(db, e.id, { work, agent, branch, commit });
      return finish(known, resultOf(known, commit, pr.body, lost.pr));
    }
    if (commit) return void updateExecution(db, e.id, { work, agent, branch, commit, step: "pushed" });
    if (!diff) return prepare(e);
    const { workspace } = await createWorkspace(config, { executionId: e.id, mirror, baseRef: base, recover: true });
    await applyDiff(workspace, diff, dirOf(e.id));
    updateExecution(db, e.id, { work, workspace: { ...workspace, baseRef: base }, agent, branch, step: "uploaded" });
  }

  async function removeFiles(e: Execution): Promise<void> {
    if (e.workspace) return removeWorkspace(config, e.workspace);
    const mirror = await ensureMirror(config.checkoutsDir, e.grant.job.repo);
    await removeUnrecorded(config, e.id, mirror);
  }

  // ---- the agents

  function chooseAgent({ grant: { job, resume } }: Execution): AgentKind {
    const accepted = resume ? [resume.agent] : job.required_tags.agents;
    const kind = (["claude", "pi"] as const).find((k) => config.tags.agents.includes(k) && (!accepted || accepted.includes(k)));
    if (!kind) throw new Error(`this worker has none of the agents ${accepted?.join(", ")}`);
    return kind;
  }

  function agentOf({ agent }: Execution): AgentKind {
    if (!agent) throw new Error("the job execution has no agent");
    return agent;
  }

  async function run(e: Execution, role: Role, begin: () => Promise<Begin>): Promise<RunEnd> {
    if (!e.workspace) throw new Error("the job execution has no workspace");
    const workspace = e.workspace;
    const agent = agentOf(e);
    // A running agent is followed at once, but a restarted daemon starts none before its lease is confirmed.
    if ((findRun(db, e.id, role)?.pid ?? null) === null) await hold(e.id);
    const { driver, path, branch, repoPath, baseSha, baseRef } = workspace;
    const handle = runAgent({
      db,
      executionId: e.id,
      role,
      dir: join(dirOf(e.id), role),
      agent,
      workspace,
      begin,
      idleTimeout: e.grant.job.idle_timeout,
      credentials,
      confirmed: async () => void (await link.confirmed(e.id)),
      onSession: (agent_session_id) => {
        if (role !== "job") return;
        const body = { agent, agent_session_id, workspace: { driver, path, branch, repoPath, baseSha, baseRef } };
        void link.report(e, { kind: "job_started", body });
      },
      log,
      ...(testAgents ? { testAgent: testAgents[role] } : {}),
    });
    running.set(e.id, handle);
    try {
      return await handle.end;
    } finally {
      running.delete(e.id);
    }
  }

  async function beginJob(e: Execution): Promise<Begin> {
    const { job, resume } = e.grant;
    if (!resume) return { prompt: job.prompt };
    // Kept on disk: a hung agent is recovered also while the worker is disconnected.
    const file = join(dirOf(e.id), "resumed.checkpoint");
    if (!existsSync(file)) {
      const archive = await link.downloadCheckpoint(e.id, resume.execution_id);
      if (!archive) throw new LeaseLost();
      if (archive === "missing") throw new Error(`the job execution ${resume.execution_id} has no checkpoint`);
      writeFileSync(`${file}.tmp`, archive, { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    }
    const { transcript } = await unpackCheckpoint(await Bun.file(file).bytes());
    return { sessionId: resume.agent_session_id, transcript, reply: { questionId: resume.question.id, text: resume.reply.text } };
  }

  /** Null when git cannot read the workspace, for example a file of another user: the transcript is stored all the same. */
  const diffOf = (e: Execution, ws: Workspace) =>
    workspaceDiff(ws, dirOf(e.id)).catch((error: Error) => {
      log(`job execution ${e.id}: the checkpoint has no diff: ${error.message}`);
      return null;
    });

  /** Every agent session leaves a checkpoint, also one that the harness has written no file for. */
  async function upload(e: Execution): Promise<void> {
    const run = findRun(db, e.id, "job");
    // A cancel that was interrupted had uploaded it before it deleted the workspace.
    if (!run?.agentSessionId || !e.workspace || !existsSync(e.workspace.path)) return;
    const { agentSessionId: agent_session_id, end } = run;
    const agent = agentOf(e);
    const checkpoint: Checkpoint = {
      transcript: (await readTranscript(agent, agent_session_id, e.workspace)) ?? {},
      base: e.workspace.baseSha,
      result: end && { agent, agent_session_id, end },
      diff: end && end.kind !== "failed" ? await diffOf(e, e.workspace) : null,
    };
    if (!(await link.uploadCheckpoint(e.id, await packCheckpoint(checkpoint, config.requestBodyLimit)))) throw new LeaseLost();
  }

  // ---- the result

  function envelope(e: Execution, summary: string) {
    const job = openRun(db, e.id, "job");
    const agent_session_id = job.agentSessionId;
    const usage = job.end?.usage ?? job.usage;
    return { agent: agent_session_id ? e.agent : null, agent_session_id, job: e.grant.job.id, summary, usage };
  }

  const failure = (e: Execution, reason: string): Result => ({ ...envelope(e, reason), reason: "failed" });

  function finish(e: Execution, result: Result): void {
    updateExecution(db, e.id, {
      result: fits(result.summary, 1) ? result : failure(e, "the reason of the result is too large"),
      step: "finished",
    });
  }

  /** The workspace and the record of a job execution that is over. */
  async function discard(e: Execution): Promise<void> {
    for (const role of ["job", "publishing"] as const) await stopAgent(db, e.id, role);
    await removeFiles(e);
    rmSync(dirOf(e.id), { recursive: true, force: true });
    deleteExecution(db, e.id);
    link.claim();
  }

  // ---- publishing

  /** The finished work: of this job execution, or of the lost one whose publication it completes. */
  function workOf(e: Execution): Work {
    if (e.work) return e.work;
    const run = findRun(db, e.id, "job");
    if (!run?.end || run.end.kind === "failed" || !run.agentSessionId || !e.workspace) throw new Error("there is no finished work");
    return { execution_id: e.id, agent: agentOf(e), agent_session_id: run.agentSessionId, base: e.workspace.baseSha, end: run.end };
  }

  const lastMessage = ({ end }: Work) => (end.kind === "question" ? end.text : end.summary);

  /** `commit` is null when nothing was pushed. */
  function resultOf(e: Execution, commit: CommitId | null, message: string, pr: string | null): Result {
    const { execution_id, agent, agent_session_id, base, end } = workOf(e);
    const common = { agent, agent_session_id, job: e.grant.job.id, usage: end.usage, ...(pr ? { pr } : {}) };
    if (end.kind === "completed") return { ...common, reason: "completed", summary: message, ...(commit ? { commit } : {}) };
    const branch = pr && e.branch ? { branch: e.branch } : {};
    const question = { id: end.id, text: end.text, commit: commit ?? base, execution_id, ...branch };
    return { ...common, reason: "input_required", summary: end.text, question };
  }

  /** Nothing is to be pushed. The PR, if the job has one, keeps its text. */
  async function finishUnchanged(e: Execution, message: string): Promise<void> {
    await hold(e.id);
    const pr = await targetOf(e);
    if (pr && workOf(e).end.kind === "completed") await markQuestionReady(e, pr, () => hold(e.id));
    finish(e, resultOf(e, null, message, pr?.url ?? null));
  }

  /** Only the publishing agent's own failure makes it start again. */
  function startAgain(e: Execution, reason: string): Error {
    resetRun(db, { executionId: e.id, role: "publishing" });
    return new Error(`the publishing agent ${reason}`);
  }

  /** Runs the publishing agent to its final message. */
  async function finalMessage(e: Execution, prompt: () => Promise<string>): Promise<string> {
    const published = await run(e, "publishing", async () => ({ prompt: await prompt() }));
    if (published.kind === "stopped") throw new LeaseLost();
    if (published.kind === "question") throw startAgain(e, "asked a question");
    if (published.kind === "failed") throw startAgain(e, `failed: ${published.summary}`);
    if (!fits(published.summary, 1)) throw startAgain(e, "wrote a final message that is too large");
    return published.summary;
  }

  /** The publishing agent commits the work, merges it with the PR branch and writes the final message. */
  async function merge(e: Execution): Promise<void> {
    const work = workOf(e);
    const { workspace, branch } = e;
    if (!workspace || !branch) throw new Error("the job execution has no workspace");
    const mirror = workspace.repoPath;
    const asked = work.end.kind === "question";
    const text = lastMessage(work);
    if (asked && !(await hasUncommitted(workspace)) && (await headCommit(workspace)) === workspace.baseSha) return finishUnchanged(e, text);
    const message = await finalMessage(e, async () => {
      await fetchMirror(mirror);
      const tip = await branchTip(mirror, branch);
      const trailer = `${EXECUTION_TRAILER}: ${work.execution_id}`;
      return publishingPrompt({ prompt: e.grant.job.prompt, lastMessage: text, asked, branch, tip, trailer });
    });
    await checkpointWorkspace(config, workspace);
    const commit = await headCommit(workspace);
    const tip = await branchTip(mirror, branch);
    if (tip ? await isIn(mirror, commit, tip) : commit === workspace.baseSha) {
      // The workspace is deleted after this, and the work with it.
      if (await hasUncommitted(workspace)) throw startAgain(e, "committed nothing and left changes in the workspace");
      return finishUnchanged(e, message);
    }
    if (tip && !(await isIn(mirror, tip, commit))) throw startAgain(e, `did not merge ${tip}`);
    // Without the trailer a replacement could not tell that this work has been pushed.
    if ((await findPublished(mirror, commit, work.execution_id)) !== commit) {
      throw startAgain(e, `did not end the message of ${commit} with the trailer ${EXECUTION_TRAILER}`);
    }
    updateExecution(db, e.id, { commit, message, step: "merged" });
  }

  async function push(e: Execution): Promise<void> {
    const { workspace, branch, commit } = e;
    if (!workspace || !branch || !commit) throw new Error("the work has not been merged");
    await hold(e.id);
    if ((await pushCommit(workspace.repoPath, commit, branch)) === "pushed") {
      updateExecution(db, e.id, { step: "pushed" });
      return;
    }
    // Someone else has pushed: the publishing agent merges their commits.
    log(`job execution ${e.id}: the PR branch has new commits`);
    resetRun(db, { executionId: e.id, role: "publishing" });
    updateExecution(db, e.id, { step: "uploaded" });
  }

  /** The text of the PR for work that a lost worker has pushed. */
  async function describe(e: Execution, mirror: string, commit: CommitId): Promise<string> {
    const work = workOf(e);
    // The lost worker gave its own PR this text when it opened it. A target PR may still have the text from before.
    const opened = e.grant.job.target_pr ? null : await currentPullRequest(e);
    if (opened) return opened.body;
    if (!e.workspace) {
      const { workspace } = await createWorkspace(config, { executionId: e.id, mirror, baseRef: commit, recover: true });
      updateExecution(db, e.id, { workspace: { ...workspace, baseRef: commit } });
    }
    const { prompt } = e.grant.job;
    const asked = work.end.kind === "question";
    return finalMessage(read(e.id), async () =>
      describingPrompt({ prompt, lastMessage: lastMessage(work), asked, base: work.base, commit }),
    );
  }

  /** The work is in the PR branch: record that, and complete and verify the PR. */
  async function open(e: Execution): Promise<void> {
    const { branch, commit } = e;
    if (!branch || !commit) throw new Error("the work has not been pushed");
    const mirror = await ensureMirror(config.checkoutsDir, e.grant.job.repo);
    await fetchMirror(mirror);
    await hold(e.id);
    await report(e, { kind: "branch_pushed", body: { branch, commit } });
    const message = e.message ?? (await describe(e, mirror, commit));
    updateExecution(db, e.id, { message });
    const asked = workOf(e).end.kind === "question";
    const pr = await openPullRequest(e, mirror, { commit, branch, message, asked }, () => hold(e.id));
    await report(e, { kind: "job_published", body: { branch, commit, pr } });
    finish(e, resultOf(e, commit, message, pr));
  }

  const PUBLISHING = { claimed: takeOver, uploaded: merge, merged: push, pushed: open };

  /** A step that fails is repeated with the same commit. The last failure is the reason of the result. */
  async function publish(id: ExecutionId, step: keyof typeof PUBLISHING): Promise<void> {
    for (let retry = 0; ; retry++) {
      try {
        return await PUBLISHING[step](read(id));
      } catch (error) {
        if (error instanceof LeaseLost) throw error;
        log(`job execution ${id}: publishing failed: ${messageOf(error as Error)}`);
        if (retry === PUBLISH_RETRIES) return finish(read(id), failure(read(id), `publishing failed: ${messageOf(error as Error)}`));
        await Bun.sleep(config.retry.retryDelay * 1000 * 2 ** retry);
      }
    }
  }

  // ---- the steps

  const questionProblem = (text: string) => (text.trim() === "" ? "is a question without text" : fits(text, 2) ? null : "is too large");

  /** 5.11: the agent is stopped, its checkpoint uploaded and the workspace deleted before the cancel is confirmed. */
  async function cancel(e: Execution): Promise<void> {
    await stopAgent(db, e.id, "job");
    await upload(e);
    await removeFiles(e);
    finish(e, { ...envelope(e, "cancelled"), reason: "cancelled" });
  }

  async function step(e: Execution): Promise<void> {
    switch (e.step) {
      case "claimed": {
        await hold(e.id);
        if (findRun(db, e.id, "job")?.stopReason === "cancel") return cancel(e);
        if (e.grant.publishing) return publish(e.id, "claimed");
        try {
          return await prepare(e);
        } catch (error) {
          return finish(e, failure(e, `the workspace could not be prepared: ${messageOf(error as Error)}`));
        }
      }
      case "prepared": {
        const end = await run(e, "job", () => beginJob(e));
        if (end.kind !== "stopped") return void updateExecution(db, e.id, { step: "ended" });
        if (end.reason === "stale_lease") throw new LeaseLost();
        return cancel(e);
      }
      case "ended": {
        const end = findRun(db, e.id, "job")?.end;
        if (end?.kind === "failed") {
          await upload(e);
          return finish(e, failure(e, end.summary));
        }
        const unusable = !end
          ? "is missing"
          : end.kind === "question"
            ? questionProblem(end.text)
            : fits(end.summary, 1)
              ? null
              : "is too large";
        if (unusable) {
          await upload(e);
          return finish(e, failure(e, `the agent result ${unusable}`));
        }
        await report(e, { kind: "job_publishing", body: {} });
        await upload(e);
        return void updateExecution(db, e.id, { step: "uploaded" });
      }
      case "uploaded":
      case "merged":
      case "pushed":
        return publish(e.id, e.step);
      case "finished":
        if (!e.result) throw new Error("the job execution has no result");
        await report(e, { kind: "job_finished", body: e.result });
        return discard(read(e.id));
    }
  }

  async function drive(id: ExecutionId): Promise<void> {
    let failures = 0;
    for (let e = findExecution(db, id); e; e = findExecution(db, id)) {
      try {
        if (e.lease !== "held") await discard(e);
        else await step(e);
        failures = 0;
      } catch (error) {
        if (error instanceof LeaseLost && read(id).lease !== "held") continue;
        log(`job execution ${id}: ${messageOf(error as Error)}`);
        // A result is reported, and the files of a job execution that is over are deleted, however often it takes.
        if (++failures > STEP_RETRIES && e.lease === "held" && e.step !== "finished")
          finish(read(id), failure(read(id), messageOf(error as Error)));
        else await Bun.sleep(config.retry.retryDelay * 1000);
      }
    }
  }

  function adopt(id: ExecutionId): void {
    if (driving.has(id)) return;
    driving.add(id);
    mkdirSync(dirOf(id), { recursive: true, mode: 0o700 });
    void drive(id).finally(() => driving.delete(id));
  }

  return {
    adopt,
    /** Continue with every job execution in the record. */
    recover: () => listExecutions(db).forEach((e) => adopt(e.id)),
    /** Has no effect once the agent has ended. */
    cancel(id: ExecutionId): void {
      if (!findExecution(db, id)) return;
      const job = openRun(db, id, "job");
      if (!job.end && job.stopReason !== "stale_lease") updateRun(db, job, { stopReason: "cancel" });
    },
    /** Another worker has the job: its agents are stopped, and nothing of it is published. */
    lose(id: ExecutionId): void {
      for (const role of ["job", "publishing"] as const) {
        const known = findRun(db, id, role);
        if (known) updateRun(db, known, { stopReason: "stale_lease" });
      }
    },
    /** The daemon ends, and its agents keep running. */
    async stop(): Promise<void> {
      await Promise.all([...running.values()].map((r) => r.detach()));
    },
  };
}
