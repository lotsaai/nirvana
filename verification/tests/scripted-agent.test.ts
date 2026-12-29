import { afterAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { branchName, commitId, encodeDef, gitRef, parseAgentEvent, toolInput } from "@nirvana/wire";
import type { AgentCommand, AgentEvent, AgentRunCommand, ExecutionId } from "@nirvana/wire";
import {
  type AgentEnd,
  type AgentRun,
  type AgentStep,
  agentConfig,
  type ExecutionScript,
  type MergeCommit,
  recordedRuns,
  recordedSteers,
  SCRIPTED_AGENT,
} from "../src/agent-script.ts";
import { git, runChecked, runGit } from "../src/git.ts";
import { GitRemote } from "../src/git-remote.ts";
import { writeIdentity } from "../src/launch.ts";
import { RecordLog } from "../src/waiting.ts";
import { ProcessWatch } from "../src/process-watch.ts";
import { BRANCH, newCommentId, newExecutionId, scratchDir, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const watch = new ProcessWatch();
afterAll(() => watch.stop());
const START: AgentStep = { kind: "start_session", session_id: "s1", is_saved: true };
const DONE: AgentEnd = { kind: "emit", event: { type: "result", outcome: "completed", summary: "Done" } };
const CALL = { type: "tool_call", call_id: "c1", name: "bash", input: toolInput('{"command":"make"}') } as const;
const say = (text: string): AgentStep => ({ kind: "emit", event: { type: "message", text } });

interface Folders {
  readonly dir: string;
  readonly workspace: string;
  readonly session_dir: string;
  readonly state_dir: string;
  /** HOME of the agent, with the identity of a worker. */
  readonly home: string;
}

async function folders(): Promise<Folders> {
  const dir = await scratchDir(defer);
  const at = (name: string) => join(dir, name);
  const paths = { workspace: at("work"), session_dir: at("sessions"), state_dir: at("state"), home: at("home") };
  await mkdir(paths.workspace);
  writeIdentity(paths.home);
  return { dir, ...paths };
}

const jobCommand = ({ workspace, session_dir }: Folders, execution_id: ExecutionId): AgentRunCommand => ({
  type: "run",
  mode: "start",
  role: "job",
  agent: "claude",
  execution_id,
  workspace,
  session_dir,
  prompt: "Do it",
});

/** Runs the executable as the daemon does. */
function launch(config: string, command: AgentRunCommand, environmentId: string = command.execution_id) {
  const proc = Bun.spawn([SCRIPTED_AGENT], {
    cwd: command.workspace,
    env: {
      PATH: process.env.PATH,
      HOME: join(dirname(command.workspace), "home"),
      GIT_CONFIG_NOSYSTEM: "1",
      NIRVANA_EXECUTION_ID: environmentId,
      NIRVANA_AGENT_CONFIG: config,
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  defer(() => proc.kill("SIGKILL"));
  const events = new RecordLog<AgentEvent>();
  const send = (next: AgentCommand) => {
    proc.stdin.write(`${encodeDef("AgentCommand", next)}\n`);
    proc.stdin.flush();
  };
  const readAll = async () => {
    const decoder = new TextDecoder();
    let rest = "";
    for await (const chunk of proc.stdout) {
      const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) events.append(parseAgentEvent(line));
    }
  };
  const ended = Promise.all([readAll(), new Response(proc.stderr).text(), proc.exited]).then(([, stderr]) => ({
    events: events.items,
    stderr,
    code: proc.exitCode,
    signal: proc.signalCode,
  }));
  send(command);
  return { events, send, ended };
}

const script = (state_dir: string, runs: readonly AgentRun[], more: Partial<ExecutionScript> = {}) =>
  agentConfig({ state_dir, scripts: [{ role: "job", execution: "any", runs, ...more }], watch_port: watch.port });

const sessionLines = (dirs: Folders) => readFileSync(join(dirs.session_dir, "s1.jsonl"), "utf8").trim().split("\n");

test("a run reports its steps in order, changes files, and adds only progress to its session", async () => {
  const dirs = await folders();
  await writeFile(join(dirs.workspace, "old.txt"), "old");
  const steps: AgentStep[] = [
    START,
    say("Working"),
    { kind: "emit", event: CALL },
    { kind: "emit", event: { type: "tool_result", call_id: "c1", output: "ok" } },
    { kind: "emit", event: { type: "usage", input_tokens: 3, output_tokens: 4 } },
    { kind: "write_file", path: "src/new.txt", content: "new" },
    { kind: "delete_file", path: "old.txt" },
  ];
  const command = jobCommand(dirs, newExecutionId());
  const { events, code, stderr } = await launch(script(dirs.state_dir, [{ steps, end: DONE }]), command).ended;

  expect([code, stderr]).toEqual([0, ""]);
  expect(events.map((event) => event.type)).toEqual(["status", "message", "tool_call", "tool_result", "usage", "result"]);
  expect(events[2]).toEqual(CALL);
  expect(readFileSync(join(dirs.workspace, "src/new.txt"), "utf8")).toBe("new");
  expect(existsSync(join(dirs.workspace, "old.txt"))).toBe(false);
  expect(sessionLines(dirs).map((line) => parseAgentEvent(line).type)).toEqual(["status", "message", "tool_call", "tool_result", "result"]);
  expect(recordedRuns(dirs.state_dir, "job", command.execution_id)).toEqual([command]);
});

test("an unsaved session leaves no file, and cannot be resumed", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const run: AgentRun = { steps: [{ ...START, is_saved: false }, say("Hi")], end: DONE };
  const config = script(dirs.state_dir, [run, { steps: [], end: DONE }]);
  expect((await launch(config, command).ended).events[0]).toMatchObject({ status: "session_started", session_id: "s1" });
  expect(existsSync(dirs.session_dir)).toBe(false);

  const { events, code } = await launch(config, { ...command, mode: "resume", session_id: "s1" }).ended;
  expect(code).toBe(0);
  expect(events).toEqual([{ type: "result", outcome: "error", error: expect.stringContaining("no session s1") }]);
});

test("a crash keeps the session and the run count, and the next run goes on", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const config = script(dirs.state_dir, [
    { steps: [START, say("One")], end: { kind: "exit", code: 9 } },
    { steps: [say("Two")], end: { kind: "sigkill" } },
    { steps: [say("Three")], end: DONE },
  ]);
  const resume = { ...command, mode: "resume", session_id: "s1" } as const;
  expect(await launch(config, command).ended).toMatchObject({ code: 9 });
  const second = await launch(config, resume).ended;
  expect(second).toMatchObject({ signal: "SIGKILL" });
  expect(second.events).toContainEqual({ type: "message", text: "Two" });
  expect(await launch(config, resume).ended).toMatchObject({ code: 0 });
  expect(sessionLines(dirs).join()).toMatch(/One.*Two.*Three.*Done/u);
  expect(recordedRuns(dirs.state_dir, "job", command.execution_id)).toEqual([command, resume, resume]);
  expect(await launch(config, resume).ended).toMatchObject({ code: 2, stderr: expect.stringContaining("run 4 of job-") });
});

test("a session goes on in another place when its files are restored there", async () => {
  const first = await folders();
  const second = await folders();
  const reply = { question_id: "q1", reply_id: newCommentId(), text: "Yes" };
  const question: AgentEnd = {
    kind: "emit",
    event: { type: "question", question_id: "q1", questions: [{ text: "A?", options: ["x", "y"] }, { text: "B?" }] },
  };
  const asked = await launch(script(first.state_dir, [{ steps: [START], end: question }]), jobCommand(first, newExecutionId())).ended;
  expect(asked.events.at(-1)).toEqual(question.event);

  await cp(first.session_dir, second.session_dir, { recursive: true });
  const command = { ...jobCommand(second, newExecutionId()), mode: "resume", session_id: "s1", reply } as const;
  const { events } = await launch(script(second.state_dir, [{ steps: [], end: DONE }]), command).ended;
  expect(events.map(({ type }) => type)).toEqual(["status", "result"]);
  expect(recordedRuns(second.state_dir, "job", command.execution_id)).toMatchObject([{ reply }]);
});

test("a hung tool ends with abort, and the resumed run records the steer", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const config = script(dirs.state_dir, [
    { steps: [START, { kind: "emit", event: CALL }], end: { kind: "hang" } },
    { steps: [{ kind: "await_steer" }, say("Going on")], end: DONE },
  ]);
  const first = launch(config, command);
  await first.events.waitFor((event) => event.type === "tool_call", "tool call");
  first.send({ type: "abort" });
  const aborted = await first.ended;
  expect(aborted.code).toBe(0);
  expect(aborted.events.at(-1)).toMatchObject({ type: "result", outcome: "aborted" });

  const second = launch(config, { ...command, mode: "resume", session_id: "s1" });
  second.send({ type: "steer", message: "make hung for 60 s" });
  expect((await second.ended).events.at(-1)).toEqual(DONE.event);
  expect(recordedSteers(dirs.state_dir, "job", command.execution_id)).toEqual(["make hung for 60 s"]);
});

test("abort also ends the wait for a steer", async () => {
  const dirs = await folders();
  const config = script(dirs.state_dir, [{ steps: [START, { kind: "await_steer" }], end: DONE }]);
  const agent = launch(config, jobCommand(dirs, newExecutionId()));
  await agent.events.waitFor((event) => event.type === "status", "session");
  agent.send({ type: "abort" });
  expect((await agent.ended).events.at(-1)).toMatchObject({ outcome: "aborted" });
});

test("the agent can report an error by itself", async () => {
  const dirs = await folders();
  const end: AgentEnd = { kind: "emit", event: { type: "result", outcome: "error", error: "Out of credit" } };
  const { events, code } = await launch(script(dirs.state_dir, [{ steps: [START], end }]), jobCommand(dirs, newExecutionId())).ended;
  expect([events.at(-1), code]).toEqual([end.event, 0]);
});

test("a detached process outlives the agent, and carries its execution id", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  await launch(script(dirs.state_dir, [{ steps: [START, { kind: "spawn_detached" }], end: DONE }]), command).ended;
  const [agent, left, ...others] = watch.processes.filter(({ executionId }) => executionId === command.execution_id);
  if (!agent || !left) throw new Error("expected an agent and what it left behind");
  expect([agent.kind, await agent.isAlive()]).toEqual(["agent", false]);
  expect([left.kind, await left.isAlive()]).toEqual(["left_behind", true]);
  expect(others).toEqual([]);
  await left.end();
  expect(await left.isAlive()).toBe(false);
});

test("an agent that its harness cannot watch does nothing, and leaves nothing behind", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const gone = new ProcessWatch();
  gone.stop();
  const steps: AgentStep[] = [START, { kind: "spawn_detached" }];
  const scripts: ExecutionScript[] = [{ role: "job", execution: "any", runs: [{ steps, end: DONE }] }];
  const unwatched = agentConfig({ state_dir: dirs.state_dir, scripts, watch_port: gone.port });
  expect(await launch(unwatched, command).ended).toMatchObject({ code: 2, stderr: expect.stringContaining("no harness listens") });
  expect(recordedRuns(dirs.state_dir, "job", command.execution_id)).toEqual([]);
  // Without a port the agent works, but it starts nothing that nobody would know of.
  const { code, stderr } = await launch(agentConfig({ state_dir: dirs.state_dir, scripts }), command).ended;
  expect([code, stderr]).toEqual([2, expect.stringContaining("no watch_port")]);
});

test("an execution with a script of its own does not use that of the others", async () => {
  const dirs = await folders();
  const own = newExecutionId();
  const config = agentConfig({
    state_dir: dirs.state_dir,
    scripts: [
      { role: "job", execution: "any", runs: [{ steps: [START, say("Any")], end: DONE }] },
      { role: "job", execution: own, runs: [{ steps: [START, say("Own")], end: DONE }] },
    ],
  });
  const textOf = async (execution: ExecutionId) =>
    (await launch(config, jobCommand(dirs, execution)).ended).events.filter((event) => event.type === "message");
  expect(await textOf(own)).toEqual([{ type: "message", text: "Own" }]);
  expect(await textOf(newExecutionId())).toEqual([{ type: "message", text: "Any" }]);
});

test("another NIRVANA_EXECUTION_ID is an error, and is not counted as a run", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const config = script(dirs.state_dir, [{ steps: [START], end: DONE }]);
  const { code, stderr, events } = await launch(config, command, newExecutionId()).ended;
  expect([code, events.length]).toEqual([2, 0]);
  expect(stderr).toContain("NIRVANA_EXECUTION_ID is");
  expect(recordedRuns(dirs.state_dir, "job", command.execution_id)).toEqual([]);
});

const inRun = (steps: string, end = '{"kind":"hang"}') =>
  `{"state_dir":"/s","scripts":[{"role":"job","execution":"any","runs":[{"steps":[${steps}],"end":${end}}]}]}`;
const RUN = "/scripts/0/runs/0";

test.each([
  ["", "not JSON"],
  ["[]", "/ must be object"],
  ['{"state_dir":"/s"}', "/ must have required properties scripts"],
  ['{"state_dir":"/s","scripts":[],"x":1}', "/ must not have additional properties"],
  ['{"state_dir":"/s","scripts":[{"role":"boss","execution":"any","runs":[]}]}', "/scripts/0/role must be equal to one of"],
  ['{"state_dir":"/s","scripts":[{"role":"job","execution":"1","runs":[]}]}', "/scripts/0/execution must match pattern"],
  [inRun('{"kind":"fly"}'), `${RUN}/steps/0/kind must be equal to one of`],
  [inRun("{}"), `${RUN}/steps/0 must have required properties kind`],
  [inRun('{"kind":"delete_file"}'), `${RUN}/steps/0 must have required properties path`],
  [inRun('{"kind":"await_steer","x":1}'), `${RUN}/steps/0 must not have additional properties`],
  [inRun('{"kind":"commit","message":"M","trailer":"no"}'), `${RUN}/steps/0/trailer must be boolean`],
  [inRun('{"kind":"merge","theirs":null,"commit":null}'), `${RUN}/steps/0/theirs must be string`],
  [inRun('{"kind":"merge","theirs":"x"}'), `${RUN}/steps/0 must have required properties commit`],
  [inRun('{"kind":"merge","theirs":"x","commit":{"message":"M"}}'), `${RUN}/steps/0/commit must have required properties resolutions`],
  [inRun('{"kind":"emit","event":{"type":"message"}}'), `${RUN}/steps/0/event must have required properties text`],
  [inRun('{"kind":"emit","event":{"type":"result","outcome":"completed","summary":""}}'), `${RUN}/steps/0/event/type`],
  [inRun('{"kind":"emit","event":{"type":"status","status":"session_started","session_id":"s"}}'), `${RUN}/steps/0/event/status`],
  [inRun("", '{"kind":"emit","event":{"type":"message","text":"x"}}'), `${RUN}/end/event/type must be equal to one of`],
  [inRun("", '{"kind":"exit","code":256}'), `${RUN}/end/code must be <= 255`],
  [inRun("", '{"kind":"exit","code":-1}'), `${RUN}/end/code must be >= 0`],
  [inRun("", '{"kind":"exit","code":1.5}'), `${RUN}/end/code must be integer`],
])("the config %s is refused", async (config, message) => {
  const { code, stderr } = await launch(config, jobCommand(await folders(), newExecutionId())).ended;
  expect(code).toBe(2);
  expect(stderr).toContain(message);
});

const publishingCommand = (dirs: Folders, execution_id: ExecutionId, work_execution_id: ExecutionId): AgentRunCommand => ({
  ...jobCommand(dirs, execution_id),
  role: "publishing",
  mode: "start",
  work_execution_id,
  branch: BRANCH,
});

// The publisher works in a worktree of a bare mirror, as in the worktree driver.
async function publisherWorkspace(...head: string[]) {
  const dirs = await folders();
  const remote = await GitRemote.create(join(dirs.dir, "origin"));
  const base = await remote.seed({ "a.txt": "base\n", "keep.txt": "keep\n" });
  const mirror = join(dirs.dir, "mirror.git");
  await git(dirs.dir, ["clone", "--quiet", "--mirror", remote.url, mirror]);
  await git(mirror, ["branch", BRANCH, "main"]);
  await git(mirror, ["worktree", "add", "--quiet", ...head, dirs.workspace, BRANCH]);
  const work = newExecutionId();
  const command = (execution_id: ExecutionId) => publishingCommand(dirs, execution_id, work);
  const push = () => git(mirror, ["push", "--quiet", remote.url, `refs/heads/${BRANCH}`]);
  return { dirs, remote, base, mirror, work, command, push };
}
const MESSAGE = "Add the thing\n\nWhat was done\n---\n# not a comment\n\nReviewed-by: nobody";
const publisher = (state_dir: string, runs: readonly AgentRun[]) => script(state_dir, runs, { role: "publishing" });

test.each([[[]], [["--detach"]]])("a publisher commits everything on the branch (worktree %j)", async (head) => {
  const { dirs, remote, base, work, command, push } = await publisherWorkspace(...head);
  await writeFile(join(dirs.workspace, "a.txt"), "changed\n");
  const steps: AgentStep[] = [START, { kind: "delete_file", path: "keep.txt" }, { kind: "commit", message: MESSAGE }];
  const config = publisher(dirs.state_dir, [{ steps, end: DONE }]);
  expect(await launch(config, command(newExecutionId())).ended).toMatchObject({ code: 0, stderr: "" });
  await push();
  const commit = await remote.newestCommitOf(BRANCH, work);
  expect(commit?.parents).toEqual([base]);
  expect(commit?.message.replace(`\n\nNirvana-Execution: ${work}\n`, "")).toBe(MESSAGE);
  expect(await remote.readFile(BRANCH, "keep.txt")).toBeNull();
  expect(await git(dirs.workspace, ["status", "--porcelain"])).toBe("");
});

test("a publisher can leave a file behind that it has not committed", async () => {
  const { dirs, command } = await publisherWorkspace();
  const steps: AgentStep[] = [
    { kind: "write_file", path: "b.txt", content: "b" },
    { kind: "commit", message: "B" },
    { kind: "write_file", path: "left.txt", content: "x" },
  ];
  await launch(publisher(dirs.state_dir, [{ steps, end: DONE }]), command(newExecutionId())).ended;
  expect(await git(dirs.workspace, ["status", "--porcelain"])).toBe("?? left.txt");
});

test("a publisher of another execution continues the count of the work", async () => {
  const { dirs, command, work } = await publisherWorkspace();
  const config = agentConfig({
    state_dir: dirs.state_dir,
    scripts: [
      {
        role: "publishing",
        execution: work,
        runs: [
          { steps: [say("First")], end: { kind: "sigkill" } },
          { steps: [say("Second")], end: DONE },
        ],
      },
    ],
  });
  const takeover = newExecutionId();
  expect(await launch(config, command(work)).ended).toMatchObject({ signal: "SIGKILL" });
  const { events } = await launch(config, command(takeover)).ended;
  expect(events[0]).toEqual({ type: "message", text: "Second" });
  expect(recordedRuns(dirs.state_dir, "publishing", work).map(({ execution_id }) => execution_id)).toEqual([work, takeover]);
  expect(readdirSync(dirs.state_dir).toSorted()).toEqual([`publishing-${work}.1.json`, `publishing-${work}.2.json`]);
});

test.each(["commit id", "ref"])("a publisher merges a competing commit that is named by its %s and resolves its conflict", async (how) => {
  const { dirs, remote, work, command, push, mirror } = await publisherWorkspace();
  await writeFile(join(dirs.workspace, "a.txt"), "ours\n");
  const theirs = await remote.pushCommit(BRANCH, { message: "Theirs", files: { "a.txt": "theirs\n", "t.txt": "t" } });
  const ref = "refs/remotes/origin/work";
  await git(mirror, ["fetch", "--quiet", "--refmap=", "origin", how === "ref" ? `refs/heads/${BRANCH}:${ref}` : theirs]);
  const merge: AgentStep = {
    kind: "merge",
    theirs: gitRef(how === "ref" ? ref : theirs),
    commit: { message: MESSAGE, resolutions: { "a.txt": "both\n" } },
  };
  const config = publisher(dirs.state_dir, [
    { steps: [{ kind: "commit", message: "Ours" }], end: DONE },
    { steps: [merge], end: DONE },
  ]);
  await launch(config, command(work)).ended;
  const ours = commitId(await git(dirs.workspace, ["rev-parse", "HEAD"]));
  expect(await launch(config, command(work)).ended).toMatchObject({ code: 0, stderr: "" });
  await push();
  const commit = await remote.newestCommitOf(BRANCH, work);
  expect(commit?.parents).toEqual([ours, theirs]);
  expect(commit?.message).toBe(`${MESSAGE}\n\nNirvana-Execution: ${work}\n`);
  expect(new TextDecoder().decode((await remote.readFile(BRANCH, "a.txt")) ?? undefined)).toBe("both\n");
  expect(await remote.readFile(BRANCH, "t.txt")).not.toBeNull();
});

test("what a script cannot do ends the agent with an error", async () => {
  const { dirs, remote, mirror, command, work } = await publisherWorkspace();
  await writeFile(join(dirs.workspace, "a.txt"), "ours\n");
  const theirs = gitRef("refs/remotes/origin/work");
  const merge: AgentStep = { kind: "merge", theirs, commit: { message: "M", resolutions: {} } };
  const config = publisher(dirs.state_dir, [
    { steps: [{ kind: "commit", message: "Ours" }], end: DONE },
    { steps: [{ kind: "commit", message: "Nothing" }], end: DONE },
    { steps: [{ kind: "write_file", path: "../out.txt", content: "" }], end: DONE },
    { steps: [merge], end: DONE },
  ]);
  await remote.pushCommit(BRANCH, { message: "Theirs", files: { "a.txt": "theirs\n" } });
  await git(mirror, ["fetch", "--quiet", "--refmap=", "origin", `refs/heads/${BRANCH}:${theirs}`]);
  await launch(config, command(work)).ended;
  for (const message of ["nothing to commit", "not a file of the workspace", "does not resolve the conflict in a.txt"]) {
    const { code, stderr } = await launch(config, command(work)).ended;
    expect(code).toBe(2);
    expect(stderr).toContain(message);
  }
  expect((await runGit(dirs.workspace, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code).toBe(0);
});

test("the agent of a job does not commit", async () => {
  const dirs = await folders();
  const config = script(dirs.state_dir, [{ steps: [{ kind: "commit", message: "M" }], end: DONE }]);
  expect(await launch(config, jobCommand(dirs, newExecutionId())).ended).toMatchObject({
    code: 2,
    stderr: expect.stringContaining("only a publisher commits"),
  });
});

test("a resumed run with a reply needs the question in its session", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const reply = { question_id: "q1", reply_id: newCommentId(), text: "Yes" };
  const other: AgentEnd = { kind: "emit", event: { type: "question", question_id: "q2", questions: [{ text: "B?" }] } };
  const config = script(dirs.state_dir, [
    { steps: [START], end: { kind: "exit", code: 0 } },
    { steps: [say("Must not run")], end: other },
    { steps: [], end: other },
    { steps: [say("Must not run")], end: DONE },
  ]);
  const resume = { ...command, mode: "resume", session_id: "s1" } as const;
  const refused: AgentEvent[] = [{ type: "result", outcome: "error", error: expect.stringContaining("no question q1") }];
  await launch(config, command).ended;
  expect(sessionLines(dirs)).toHaveLength(1);
  expect((await launch(config, { ...resume, reply }).ended).events).toEqual(refused);
  await launch(config, resume).ended;
  expect((await launch(config, { ...resume, reply }).ended).events).toEqual(refused);
});

test.each([
  ["a line that is not an event", '{"type":"message"}\n'],
  ["a line that is cut off", '{"type":"message","te'],
  ["a last line without its end", '{"type":"message","text":"x"}'],
])("a session with %s cannot be resumed", async (_name, rest) => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const config = script(dirs.state_dir, [
    { steps: [START, say("Kept")], end: { kind: "exit", code: 0 } },
    { steps: [], end: DONE },
  ]);
  await launch(config, command).ended;
  appendFileSync(join(dirs.session_dir, "s1.jsonl"), rest);
  const { events, code } = await launch(config, { ...command, mode: "resume", session_id: "s1" }).ended;
  expect(code).toBe(0);
  expect(events).toEqual([{ type: "result", outcome: "error", error: expect.stringContaining("session s1") }]);
});

test("a steer does not touch the session file", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const config = script(dirs.state_dir, [
    { steps: [START], end: { kind: "exit", code: 0 } },
    { steps: [{ kind: "await_steer" }], end: { kind: "exit", code: 0 } },
  ]);
  await launch(config, command).ended;
  const file = join(dirs.session_dir, "s1.jsonl");
  const before = readFileSync(file, "utf8");
  utimesSync(file, 1000, 1000);
  const second = launch(config, { ...command, mode: "resume", session_id: "s1" });
  second.send({ type: "steer", message: "make hung for 60 s" });
  expect((await second.ended).code).toBe(0);
  expect(readFileSync(file, "utf8")).toBe(before);
  expect(statSync(file).mtimeMs).toBe(1_000_000);
  expect(recordedSteers(dirs.state_dir, "job", command.execution_id)).toEqual(["make hung for 60 s"]);
});

test("runs of processes that overlap each get a run of their own", async () => {
  const dirs = await folders();
  const command = jobCommand(dirs, newExecutionId());
  const codes = Array.from({ length: 200 }, (_, code) => code);
  const config = script(
    dirs.state_dir,
    codes.map((code) => ({ steps: [], end: { kind: "exit", code } })),
  );
  const processes = Array.from({ length: 8 }, () => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/claims.ts")], {
      env: { PATH: process.env.PATH, NIRVANA_AGENT_CONFIG: config, CLAIMS: "25" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
    defer(() => proc.kill("SIGKILL"));
    return { proc, output: proc.stdout.getReader() };
  });
  const decoder = new TextDecoder();
  for (const { output } of processes) expect(decoder.decode((await output.read()).value)).toBe("ready\n");
  for (const { proc } of processes) {
    proc.stdin.write(encodeDef("AgentCommand", command));
    proc.stdin.end();
  }
  const claimed = await Promise.all(processes.map(async ({ output }) => JSON.parse(decoder.decode((await output.read()).value))));
  expect(claimed.flat().toSorted((a, b) => a - b)).toEqual(codes);
  expect(recordedRuns(dirs.state_dir, "job", command.execution_id)).toHaveLength(codes.length);
});

test("a merge does not fetch what the worker has not fetched", async () => {
  const { dirs, remote, command, work } = await publisherWorkspace();
  await writeFile(join(dirs.workspace, "a.txt"), "ours\n");
  const theirs = await remote.pushCommit(BRANCH, { message: "Theirs", files: { "a.txt": "theirs\n" } });
  const merge: AgentStep = { kind: "merge", theirs: gitRef(theirs), commit: { message: "M", resolutions: { "a.txt": "both\n" } } };
  const config = publisher(dirs.state_dir, [{ steps: [{ kind: "commit", message: "Ours" }, merge], end: DONE }]);
  const { code, stderr } = await launch(config, command(work)).ended;
  expect(code).toBe(2);
  expect(stderr).toContain(`${theirs} was not merged`);
  expect((await runGit(dirs.workspace, ["cat-file", "-e", theirs])).code).not.toBe(0);
});

test("a publisher can leave the conflicts of a merge, but only when there are some", async () => {
  const { dirs, remote, mirror, command, work } = await publisherWorkspace();
  await writeFile(join(dirs.workspace, "a.txt"), "ours\n");
  const conflicting = await remote.pushCommit(BRANCH, { message: "Theirs", files: { "a.txt": "theirs\n" } });
  const harmless = await remote.pushCommit(branchName("other"), { message: "Other", files: { "o.txt": "o" } });
  await git(mirror, ["fetch", "--quiet", "--refmap=", "origin", conflicting, harmless]);
  const leave = (theirs: string): AgentStep => ({ kind: "merge", theirs: gitRef(theirs), commit: null });
  const config = publisher(dirs.state_dir, [
    { steps: [{ kind: "commit", message: "Ours" }, leave(conflicting)], end: DONE },
    { steps: [leave(harmless)], end: DONE },
  ]);
  expect(await launch(config, command(work)).ended).toMatchObject({ code: 0, stderr: "" });
  expect(await git(dirs.workspace, ["status", "--porcelain"])).toBe("UU a.txt");
  expect(await git(dirs.workspace, ["log", "-1", "--format=%s"])).toBe("Ours");

  await git(dirs.workspace, ["merge", "--abort"]);
  const second = await launch(config, command(work)).ended;
  expect(second.code).toBe(2);
  expect(second.stderr).toContain("has no conflict that could be left");
});

test("a publisher can leave the trailer out", async () => {
  const { dirs, remote, command, work, push } = await publisherWorkspace();
  await writeFile(join(dirs.workspace, "a.txt"), "changed\n");
  const steps: AgentStep[] = [{ kind: "commit", message: MESSAGE, trailer: false }];
  expect(await launch(publisher(dirs.state_dir, [{ steps, end: DONE }]), command(work)).ended).toMatchObject({ code: 0, stderr: "" });
  await push();
  expect((await remote.commits(BRANCH))[0]).toMatchObject({ message: `${MESSAGE}\n`, executions: [] });
});

test("the git processes of the agent carry its execution id", async () => {
  const { dirs, mirror, command } = await publisherWorkspace();
  const execution = newExecutionId();
  const seen = join(dirs.dir, "seen");
  await writeFile(join(mirror, "hooks/post-commit"), `#!/bin/sh\nprintf %s "$NIRVANA_EXECUTION_ID" > '${seen}'\n`, { mode: 0o755 });
  await writeFile(join(dirs.workspace, "a.txt"), "changed\n");
  const steps: AgentStep[] = [{ kind: "commit", message: "Work" }];
  await launch(publisher(dirs.state_dir, [{ steps, end: DONE }]), command(execution)).ended;
  expect(readFileSync(seen, "utf8")).toBe(execution);
});

test("a publisher can leave the trailer out of a merge", async () => {
  const { dirs, remote, mirror, command, work, push } = await publisherWorkspace();
  await writeFile(join(dirs.workspace, "a.txt"), "ours\n");
  const theirs = await remote.pushCommit(BRANCH, { message: "Theirs", files: { "a.txt": "theirs\n" } });
  await git(mirror, ["fetch", "--quiet", "--refmap=", "origin", theirs]);
  const resolved = { message: MESSAGE, resolutions: { "a.txt": "both\n" }, trailer: false };
  const steps: AgentStep[] = [
    { kind: "commit", message: "Ours" },
    { kind: "merge", theirs: gitRef(theirs), commit: resolved },
  ];
  expect(await launch(publisher(dirs.state_dir, [{ steps, end: DONE }]), command(work)).ended).toMatchObject({ code: 0, stderr: "" });
  await push();
  expect((await remote.commits(BRANCH))[0]).toMatchObject({
    message: `${MESSAGE}\n`,
    executions: [],
    parents: [expect.any(String), theirs],
  });
});

/** A jj workspace off a remote, with the branch at the base. `gitDir` is the git repository behind it. */
async function jjWorkspace(colocation: "--colocate" | "--no-colocate" = "--colocate") {
  const dirs = await folders();
  const remote = await GitRemote.create(join(dirs.dir, "origin"));
  const base = await remote.seed({ "a.txt": "base\n" });
  const env = { PATH: process.env.PATH, HOME: dirs.home, GIT_CONFIG_NOSYSTEM: "1" };
  const jj = async (...args: string[]) =>
    new TextDecoder().decode(await runChecked(["jj", "--no-pager", "--color=never", ...args], dirs.workspace, env)).trim();
  await jj("git", "clone", colocation, remote.url, ".");
  await jj("bookmark", "set", BRANCH, "-r", "main");
  await jj("git", "export");
  const gitDir = await jj("git", "root");
  const work = newExecutionId();
  const command = publishingCommand(dirs, work, work);
  const tip = async () => commitId(await git(gitDir, ["rev-parse", `refs/heads/${BRANCH}`]));
  return { dirs, remote, base, jj, gitDir, work, command, tip };
}

test.each(["--colocate", "--no-colocate"] as const)("a publisher commits in a jj workspace (%s), whose branch is bundled", async (how) => {
  const { dirs, remote, base, jj, gitDir, work, command, tip } = await jjWorkspace(how);
  expect(existsSync(join(dirs.workspace, ".git"))).toBe(how === "--colocate");
  await writeFile(join(dirs.workspace, "big.bin"), "x".repeat(2 * 1024 * 1024));
  const steps: AgentStep[] = [
    { kind: "write_file", path: "a.txt", content: "changed\n" },
    { kind: "commit", message: MESSAGE },
  ];
  expect(await launch(publisher(dirs.state_dir, [{ steps, end: DONE }]), command).ended).toMatchObject({ code: 0, stderr: "" });
  const file = join(dirs.dir, "workspace.bundle");
  await git(gitDir, ["bundle", "create", "--quiet", file, `${base}..refs/heads/${BRANCH}`]);
  const claim = { bundle: await Bun.file(file).bytes(), base, branch: BRANCH, tip: await tip() };
  expect(await remote.verifyBundle(claim)).toEqual([claim.tip]);
  expect(await jj("status")).toContain("The working copy has no changes.");
  expect(await git(gitDir, ["log", "-1", "--format=%an <%ae>%n%B", claim.tip])).toBe(
    `Verification Worker <worker@example.test>\n${MESSAGE}\n\nNirvana-Execution: ${work}\n`,
  );
  expect(await git(gitDir, ["ls-tree", "--name-only", claim.tip])).toBe("a.txt\nbig.bin");
});

test("a publisher merges a competing commit in a jj workspace, or leaves its conflicts", async () => {
  const { dirs, remote, jj, gitDir, work, command, tip } = await jjWorkspace();
  const theirs = await remote.pushCommit(BRANCH, { message: "Theirs", files: { "a.txt": "theirs\n", "t.txt": "t" } });
  const ref = "refs/remotes/origin/competing";
  await git(gitDir, ["fetch", "--quiet", remote.url, `refs/heads/${BRANCH}:${ref}`]);
  const merge = (commit: MergeCommit | null): AgentStep => ({ kind: "merge", theirs: gitRef(ref), commit });
  const resolved = merge({ message: MESSAGE, resolutions: { "a.txt": "both\n" } });
  const config = publisher(dirs.state_dir, [
    { steps: [{ kind: "write_file", path: "a.txt", content: "ours\n" }, { kind: "commit", message: "Ours" }, merge(null)], end: DONE },
    { steps: [resolved], end: DONE },
    { steps: [resolved], end: DONE },
    { steps: [{ kind: "commit", message: "Nothing" }], end: DONE },
  ]);
  expect(await launch(config, command).ended).toMatchObject({ code: 0, stderr: "" });
  const ours = await tip();
  expect(await jj("status")).toContain("unresolved conflicts");

  await jj("new", BRANCH);
  expect(await launch(config, command).ended).toMatchObject({ code: 0, stderr: "" });
  expect(await git(gitDir, ["log", "-1", "--format=%P%n%B", await tip()])).toBe(
    `${ours} ${theirs}\n${MESSAGE}\n\nNirvana-Execution: ${work}\n`,
  );
  expect(await git(gitDir, ["show", `${await tip()}:a.txt`])).toBe("both");
  expect(await jj("status")).toContain("The working copy has no changes.");

  for (const message of ["already in the branch", "nothing to commit"]) {
    expect(await launch(config, command).ended).toMatchObject({ code: 2, stderr: expect.stringContaining(message) });
  }
});

test.each(["git", "jj"] as const)("a publisher commits with %s only when its home directory names an author", async (tool) => {
  const { dirs, command, tip } =
    tool === "jj"
      ? await jjWorkspace()
      : await publisherWorkspace().then(({ dirs, mirror, work, command }) => ({
          dirs,
          command: command(work),
          tip: async () => commitId(await git(mirror, ["rev-parse", `refs/heads/${BRANCH}`])),
        }));
  await writeFile(join(dirs.workspace, "a.txt"), "changed\n");
  const run: AgentRun = { steps: [{ kind: "commit", message: "Work" }], end: DONE };
  const config = publisher(dirs.state_dir, [run, run]);
  const before = await tip();

  await writeFile(join(dirs.home, ".gitconfig"), "");
  await writeFile(join(dirs.home, ".config/jj/config.toml"), "");
  expect(await launch(config, command).ended).toMatchObject({ code: 2, stderr: expect.stringMatching(/identity/iu) });
  expect(await tip()).toBe(before);

  writeIdentity(dirs.home);
  expect(await launch(config, command).ended).toMatchObject({ code: 0, stderr: "" });
  expect(await tip()).not.toBe(before);
});
