#!/usr/bin/env bun
// The agent of docs/design/wire-v0.md, 8.3, which does what NIRVANA_AGENT_CONFIG says. See agent-script.ts.
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { setImmediate } from "node:timers/promises";
import { encodeDef, parseAgentCommand, parseAgentEvent } from "@nirvana/wire";
import type { AgentCommand, AgentEvent, AgentRunCommand, BranchName, GitRef } from "@nirvana/wire";
import { type AgentEnd, type AgentScript, type AgentStep, beginRun, parseAgentScript, recordSteer } from "./agent-script.ts";
import { type CommandOutput, GIT, run, runChecked } from "./git.ts";
import { announce } from "./process-watch.ts";

const LEFT_BEHIND = join(import.meta.dir, "left-behind.ts");

/** A hang ends by itself in the end, so that a test run that is killed leaves no agent behind for good. */
const MAX_HANG_MS = 10 * 60 * 1000;
const EXIT_ERROR = 2;

class Aborted extends Error {}

function writeLine(line: string): void {
  let rest = Buffer.from(`${line}\n`);
  while (rest.length > 0) rest = rest.subarray(writeSync(1, rest));
}

/** What arrives on stdin after the run command. */
class Controls {
  readonly #steers: string[] = [];
  readonly #waiting: ((message: string) => void)[] = [];
  readonly #stopped = Promise.withResolvers<never>();
  #reason: Error | null = null;

  constructor() {
    // Whoever waits gets the rejection. Without a wait, `checkpoint` finds the reason.
    this.#stopped.promise.catch(() => {});
  }

  stop(reason: Error): void {
    this.#reason ??= reason;
    this.#stopped.reject(this.#reason);
  }

  accept(command: AgentCommand): void {
    if (command.type === "run") throw new Error("a second run command");
    if (command.type === "abort") return this.stop(new Aborted());
    const next = this.#waiting.shift();
    if (next) next(command.message);
    else this.#steers.push(command.message);
  }

  /** Lets what has arrived be read. Throws when that ends the run. */
  async checkpoint(): Promise<void> {
    await setImmediate();
    if (this.#reason) throw this.#reason;
  }

  /** Settles as `promise` does, unless `abort` comes first. */
  orAborted<T>(promise: Promise<T>): Promise<T> {
    return Promise.race([promise, this.#stopped.promise]);
  }

  steer(): Promise<string> {
    const { promise, resolve } = Promise.withResolvers<string>();
    const [first] = this.#steers.splice(0, 1);
    if (first === undefined) this.#waiting.push(resolve);
    else resolve(first);
    return this.orAborted(promise);
  }
}

/** The session file, to which genuine progress is added. An unsaved session has none. */
class Session {
  #file: string | null = null;

  start(command: AgentRunCommand, sessionId: string, isSaved: boolean): void {
    if (command.mode === "resume") throw new Error("a resumed run has its session already");
    if (isSaved) {
      const file = sessionFile(command, sessionId);
      mkdirSync(command.session_dir, { recursive: true });
      writeFileSync(file, `${encodeDef("AgentEvent", { type: "status", status: "session_started", session_id: sessionId })}\n`);
      this.#file = file;
    }
    emit({ type: "status", status: "session_started", session_id: sessionId });
  }

  /** Returns why `session_dir` does not hold this session, with the question that is answered. Null when it does. */
  resume(command: AgentRunCommand, sessionId: string): string | null {
    const { session_dir, reply } = command;
    const file = sessionFile(command, sessionId);
    if (!existsSync(file)) return `no session ${sessionId} in ${session_dir}`;
    let events: AgentEvent[];
    try {
      events = readSession(file);
    } catch (error) {
      return `session ${sessionId} in ${session_dir} is damaged: ${error instanceof Error ? error.message : error}`;
    }
    const [first] = events;
    if (first?.type !== "status" || first.status !== "session_started" || first.session_id !== sessionId) {
      return `session ${sessionId} in ${session_dir} is damaged: it does not start with its own id`;
    }
    if (reply && !events.some((event) => event.type === "question" && event.question_id === reply.question_id)) {
      return `no question ${reply.question_id} in session ${sessionId}`;
    }
    this.#file = file;
    emit(first);
    return null;
  }

  record(line: string): void {
    if (this.#file !== null) appendFileSync(this.#file, `${line}\n`);
  }
}

const sessionFile = (command: AgentRunCommand, sessionId: string): string =>
  join(command.session_dir, `${encodeURIComponent(sessionId)}.jsonl`);

/** Every event of a session file. Throws when one of them is damaged or cut off. */
function readSession(file: string): AgentEvent[] {
  const text = readFileSync(file, "utf8");
  if (!text.endsWith("\n")) throw new Error("its last line has no end");
  return text.slice(0, -1).split("\n").map(parseAgentEvent);
}

const emit = (event: AgentEvent): void => writeLine(encodeDef("AgentEvent", event));

/** The session file is written first: who sees the event can read it there. */
function progress(session: Session, event: AgentEvent): void {
  if (event.type !== "status" && event.type !== "usage") session.record(encodeDef("AgentEvent", event));
  emit(event);
}

function workspaceFile(command: AgentRunCommand, path: string): string {
  const file = join(command.workspace, path);
  const inside = relative(command.workspace, file);
  if (inside === "" || inside.startsWith("..")) throw new Error(`not a file of the workspace: ${path}`);
  return file;
}

function writeWorkspaceFile(command: AgentRunCommand, path: string, content: string): void {
  const file = workspaceFile(command, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/**
 * Version control runs as the worker's user, with the environment of the agent and no identity of its own
 * (docs/design/v0.md, 5.13). Git must not make one up from the host name.
 */
const AGENT_GIT = [...GIT, "-c", "user.useConfigOnly=true"];
/** By itself jj leaves out new files that are large. */
const AGENT_JJ = ["jj", "--no-pager", "--color=never", "--config=snapshot.max-new-file-size=0"];

const textOf = async (output: Promise<Uint8Array>): Promise<string> => new TextDecoder().decode(await output).trimEnd();
const git = (workspace: string, args: readonly string[], input?: Uint8Array): Promise<string> =>
  textOf(runChecked([...AGENT_GIT, ...args], workspace, process.env, input));
const tryGit = (workspace: string, args: readonly string[]): Promise<CommandOutput> => run([...AGENT_GIT, ...args], workspace, process.env);
const jj = (workspace: string, args: readonly string[]): Promise<string> =>
  textOf(runChecked([...AGENT_JJ, ...args], workspace, process.env));

const isJj = (workspace: string): boolean => existsSync(join(workspace, ".jj"));

/** Commits everything, and concludes a merge. The message is kept to the byte, comment lines and `---` included. */
async function commit(command: AgentRunCommand, message: string, hasTrailer: boolean): Promise<void> {
  if (command.role !== "publishing") throw new Error("only a publisher commits");
  const { workspace, branch, work_execution_id: execution } = command;
  const text = hasTrailer ? `${message}\n\nNirvana-Execution: ${execution}\n` : `${message}\n`;
  await (isJj(workspace) ? commitWithJj : commitWithGit)(workspace, branch, text);
}

async function commitWithGit(workspace: string, branch: BranchName, text: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  // With a detached HEAD the branch has to be moved by itself.
  const head = await tryGit(workspace, ["symbolic-ref", "--quiet", "HEAD"]);
  const attached = head.code === 0 ? new TextDecoder().decode(head.stdout).trim() : null;
  if (attached !== null && attached !== ref) throw new Error(`the workspace is on ${attached}, not on ${ref}`);
  await git(workspace, ["add", "--all"]);
  await git(workspace, ["commit", "--cleanup=verbatim", "--file=-"], new TextEncoder().encode(text));
  if (attached === null) await git(workspace, ["update-ref", ref, "HEAD"]);
}

async function commitWithJj(workspace: string, branch: BranchName, text: string): Promise<void> {
  // Without an identity jj only warns, and commits as nobody.
  for (const key of ["user.name", "user.email"]) {
    if ((await jj(workspace, ["config", "get", key])) === "") throw new Error(`jj has no identity: ${key} is not set`);
  }
  const unchanged = await jj(workspace, ["log", "--no-graph", "-r", "@", "-T", 'if(empty && parents.len() < 2, "unchanged")']);
  if (unchanged !== "") throw new Error("nothing to commit");
  await jj(workspace, ["commit", `--message=${text}`]);
  await jj(workspace, ["bookmark", "set", branch, "-r", "@-"]);
  // A colocated workspace has exported it already, and any other needs this.
  await jj(workspace, ["git", "export"]);
}

/** Merges without a commit, and returns the files with a conflict. */
async function mergeWithGit(workspace: string, theirs: GitRef): Promise<string[]> {
  const merged = await tryGit(workspace, ["merge", "--quiet", "--no-ff", "--no-commit", theirs]);
  if ((await tryGit(workspace, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code !== 0) {
    throw new Error(`${theirs} was not merged: ${merged.stderr.trim() || "it is already in the branch"}`);
  }
  return (await git(workspace, ["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter(Boolean);
}

/** Leaves the merge in the working-copy commit, and returns the files with a conflict. */
async function mergeWithJj(workspace: string, theirs: GitRef): Promise<string[]> {
  const changed = await jj(workspace, ["log", "--no-graph", "-r", "@", "-T", 'if(empty, "", "changed")']);
  if (changed !== "") throw new Error(`${theirs} was not merged: the workspace has uncommitted changes`);
  // jj does not know the names of git refs. That it knows the commit is up to the worker, which has fetched it.
  const gitDir = await jj(workspace, ["git", "root"]);
  const id = await git(workspace, ["--git-dir", gitDir, "rev-parse", "--verify", "--end-of-options", `${theirs}^{commit}`]);
  if ((await jj(workspace, ["log", "--no-graph", "-r", `commit_id(${id}) & ::@-`, "-T", "commit_id"])) !== "") {
    throw new Error(`${theirs} was not merged: it is already in the branch`);
  }
  await jj(workspace, ["new", "@-", `commit_id(${id})`]);
  return (await jj(workspace, ["file", "list", "-T", 'if(conflict, path ++ "\\0")'])).split("\0").filter(Boolean);
}

async function merge(command: AgentRunCommand, step: Extract<AgentStep, { readonly kind: "merge" }>): Promise<void> {
  if (command.role !== "publishing") throw new Error("only a publisher merges");
  const { workspace } = command;
  const { theirs } = step;
  const conflicts = await (isJj(workspace) ? mergeWithJj : mergeWithGit)(workspace, theirs);
  if (step.commit === null) {
    if (conflicts.length === 0) throw new Error(`the merge of ${theirs} has no conflict that could be left`);
    return;
  }
  const { message, resolutions, trailer = true } = step.commit;
  for (const path of conflicts) {
    const content = resolutions[path];
    if (content === undefined) throw new Error(`the script does not resolve the conflict in ${path}`);
    writeWorkspaceFile(command, path, content);
  }
  await commit(command, message, trailer);
}

/** Starts a process that outlives the agent, and returns when the harness knows it. Without the harness it ends by itself. */
async function leaveBehind(
  port: number | undefined,
  options: { readonly env?: Record<string, string | undefined>; readonly detached?: boolean },
): Promise<void> {
  if (port === undefined) throw new Error("the script has no watch_port, so nothing would know the process");
  const child = Bun.spawn([process.execPath, LEFT_BEHIND, String(port)], { ...options, stdio: ["ignore", "pipe", "ignore"] });
  const { done } = await child.stdout.getReader().read();
  if (done) throw new Error("the process has ended before the harness knew it");
  child.unref();
}

async function runStep(
  step: AgentStep,
  command: AgentRunCommand,
  session: Session,
  controls: Controls,
  { state_dir, watch_port }: AgentScript,
): Promise<void> {
  switch (step.kind) {
    case "start_session":
      return session.start(command, step.session_id, step.is_saved);
    case "emit":
      return progress(session, step.event);
    case "write_file":
      return writeWorkspaceFile(command, step.path, step.content);
    case "delete_file":
      return rmSync(workspaceFile(command, step.path));
    case "await_steer":
      return recordSteer(state_dir, command, await controls.steer());
    case "spawn_detached":
      return leaveBehind(watch_port, { detached: true });
    case "spawn_unmarked":
      return leaveBehind(watch_port, { env: { PATH: process.env.PATH } });
    case "spawn_stripped": {
      const env = { PATH: process.env.PATH, NIRVANA_EXECUTION_ID: process.env.NIRVANA_EXECUTION_ID };
      return leaveBehind(watch_port, { env, detached: true });
    }
    case "write_random":
      return writeFileSync(workspaceFile(command, step.path), randomBytes(step.mib * 1024 ** 2));
    case "write_session": {
      const end = Date.now() + step.for_ms;
      while (Date.now() < end) {
        session.record(encodeDef("AgentEvent", { type: "message", text: "Still at it" }));
        await controls.orAborted(Bun.sleep(50));
      }
      return;
    }
    case "write_session_file": {
      const file = join(command.session_dir, step.path);
      mkdirSync(dirname(file), { recursive: true });
      return writeFileSync(file, step.content);
    }
    case "commit":
      return commit(command, step.message, step.trailer ?? true);
    case "merge":
      return merge(command, step);
  }
}

async function finish(end: AgentEnd, session: Session, controls: Controls): Promise<number> {
  switch (end.kind) {
    case "emit":
      progress(session, end.event);
      return 0;
    case "hang":
      await (end.ignores_abort ? Bun.sleep(MAX_HANG_MS) : controls.orAborted(Bun.sleep(MAX_HANG_MS)));
      return EXIT_ERROR;
    case "exit":
      return end.code;
    case "sigkill":
      process.kill(process.pid, "SIGKILL");
      return EXIT_ERROR;
  }
}

async function main(): Promise<number> {
  const script = parseAgentScript(process.env.NIRVANA_AGENT_CONFIG ?? "");
  if (script.watch_port !== undefined) await announce(script.watch_port, "agent");
  const controls = new Controls();
  const command = await readCommands(controls);
  if (process.env.NIRVANA_EXECUTION_ID !== command.execution_id) {
    throw new Error(`NIRVANA_EXECUTION_ID is ${process.env.NIRVANA_EXECUTION_ID}, not ${command.execution_id}`);
  }
  if (process.cwd() !== realpathSync(command.workspace)) {
    throw new Error(`the working directory is ${process.cwd()}, not the workspace ${command.workspace}`);
  }
  const { steps, end } = beginRun(script, command);
  const session = new Session();
  if (end.kind === "hang" && end.error_on_sigterm !== undefined) {
    const error = end.error_on_sigterm;
    process.on("SIGTERM", () => {
      progress(session, { type: "result", outcome: "error", error });
      process.exit(0);
    });
  }
  if (command.mode === "resume") {
    const problem = session.resume(command, command.session_id);
    if (problem !== null) {
      emit({ type: "result", outcome: "error", error: problem });
      return 0;
    }
  }
  try {
    for (const step of steps) {
      await controls.checkpoint();
      await runStep(step, command, session, controls, script);
    }
    await controls.checkpoint();
    return await finish(end, session, controls);
  } catch (error) {
    if (!(error instanceof Aborted)) throw error;
    progress(session, { type: "result", outcome: "aborted", summary: "Aborted." });
    return 0;
  }
}

/** Returns the first command, which starts the run, and passes the others on as they arrive. */
function readCommands(controls: Controls): Promise<AgentRunCommand> {
  const { promise, resolve, reject } = Promise.withResolvers<AgentRunCommand>();
  let isRunning = false;
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    try {
      const command = parseAgentCommand(line);
      if (isRunning) return controls.accept(command);
      if (command.type !== "run") throw new Error(`the first command is ${command.type}, expected run`);
      isRunning = true;
      resolve(command);
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error));
      reject(reason);
      controls.stop(reason);
    }
  });
  input.on("close", () => reject(new Error("stdin ended before the run command")));
  return promise;
}

try {
  process.exit(await main());
} catch (error) {
  console.error(`scripted agent: ${error instanceof Error ? error.message : error}`);
  process.exit(EXIT_ERROR);
}
