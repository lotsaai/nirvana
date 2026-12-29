import { expect, setDefaultTimeout, test } from "bun:test";
import { encodeDef } from "@nirvana/wire";
import type { AgentEvent } from "@nirvana/wire";
import type { Checkpoint } from "../src/index.ts";
import { TAGS, useCleanup } from "./helpers.ts";
import { refused } from "./layer1-helpers.ts";
import {
  ASKED,
  asks,
  branchIn,
  checkpointOf,
  commits,
  done,
  eventsOf,
  expectGone,
  fails,
  jobRuns,
  MAIN,
  MESSAGE,
  PUBLISH,
  publisherRuns,
  say,
  session,
  startWorld,
  textOf,
  writes,
} from "./layer2-helpers.ts";

setDefaultTimeout(60_000);
const defer = useCleanup();
const DRIVERS = [
  ["jj", "worktree"],
  ["worktree", "jj"],
] as const;
const FOLLOW_UP = "Finish the draft\n\nWith the answer";
const ANSWER = "The first.\nAnd now.";
const SESSION = "asker.jsonl";
/** What a harness keeps next to its session, with bytes that a careless copy would change. */
const TOOL_OUTPUT = { path: "asker/tool-results/call 1.txt", content: "\u0000\u0001 é\r\n\r\nno end" };
const ASKING = [
  jobRuns({
    steps: [session("asker"), say("Hm"), { kind: "write_session_file", ...TOOL_OUTPUT }, writes("draft.txt", "draft\n")],
    end: asks,
  }),
  publisherRuns(PUBLISH),
];
const linesOf = (...events: readonly AgentEvent[]): string => events.map((event) => `${encodeDef("AgentEvent", event)}\n`).join("");

/** The second transcript has the files of the first and no others, each to the byte. Returns what was added to the session. */
function addedTo(before: Checkpoint, after: Checkpoint): string | null {
  expect([...after.transcript.keys()].toSorted()).toEqual([...before.transcript.keys()].toSorted());
  for (const [path, bytes] of before.transcript) {
    const now = after.transcript.get(path) ?? new Uint8Array();
    const kept = path === SESSION ? now.subarray(0, bytes.length) : now;
    expect([path, Buffer.from(kept).toString("hex")]).toEqual([path, Buffer.from(bytes).toString("hex")]);
  }
  return textOf(after.transcript.get(SESSION)?.subarray(before.transcript.get(SESSION)?.length) ?? null);
}
const CONTINUING = [
  jobRuns({ steps: [say("I see"), writes("follow-up.txt", "more\n")], end: done() }),
  publisherRuns({ steps: [session("publisher-2"), commits(FOLLOW_UP)], end: done() }),
];

/** A worker has asked a question, with a draft of its work, and can then not be reached. */
async function askedBy(workspaceDriver: "jj" | "worktree") {
  const world = await startWorld(defer);
  const asker = await world.startWorker({ workspaceDriver, tags: { ...TAGS, agents: ["claude"] }, script: ASKING });
  const asked = await world.settled(await world.create());
  await asker.proxy.goOffline();
  const { pr, commit } = asked.last;
  if (!pr || !commit) throw new Error("expected a draft");
  // The baseline of what a continuation has to restore: the very text, options and order that the agent gave.
  const original = await checkpointOf(asker, asked.last.id);
  if (asks.kind !== "emit") throw new Error("expected a question");
  expect([...original.transcript].map(([path, bytes]) => [path, textOf(bytes)]).toSorted()).toEqual([
    [SESSION, linesOf({ type: "status", status: "session_started", session_id: "asker" }, { type: "message", text: "Hm" }, asks.event)],
    [TOOL_OUTPUT.path, TOOL_OUTPUT.content],
  ]);
  return { ...world, asked, original, pr, commit, branch: branchIn(asked.last) };
}

test.each(DRIVERS)("a reply is taken up by another worker, which completes the draft (%s to %s)", async (one, other) => {
  const { run, admin, remote, base, forge, startWorker, settled, asked, original, pr, commit, branch } = await askedBy(one);
  const { job, last: question } = asked;
  expect(job.status).toBe("input_required");
  expect(await forge.pullRequest(pr)).toMatchObject({ open: true, draft: true, branch, base: MAIN, body: MESSAGE, commit });
  const { items: open } = await admin.call("question_list", {});
  expect(open).toMatchObject([{ job_id: job.id, question_id: "question-1", text: ASKED }]);
  expect((await admin.call("comment_list", { job_id: job.id })).items).toMatchObject([{ author: "agent", text: ASKED }]);

  // By itself it would run pi, in which the session cannot go on.
  const second = await startWorker({ workspaceDriver: other, tags: { ...TAGS, agents: ["pi", "claude"] }, script: CONTINUING });
  const { reply_id, job_id } = await admin.call("question_reply", { job_id: job.id, text: ANSWER });
  const { job: continuation, last, executions } = await settled(job_id);
  expect(continuation).toMatchObject({ status: "completed", reply_id, target_pr: pr, required_tags: { agents: ["claude"] } });
  expect(last).toMatchObject({ worker_id: second.id, pr, branch, agent: "claude", agent_session_id: "asker" });
  expect(last.workspace).toMatchObject({ driver: other, branch, baseSha: commit });
  const [command, ...others] = second.runsOf("job", last.id);
  expect(others).toEqual([]);
  expect(command).toMatchObject({ mode: "resume", session_id: "asker", agent: "claude" });
  expect(command?.reply).toEqual({ question_id: "question-1", reply_id, text: ANSWER });
  const continued = await checkpointOf(second, last.id);
  expect(eventsOf(continued)).toEqual(["status", "message", "question", "message", "result"]);
  expect(addedTo(original, continued)).toBe(
    linesOf({ type: "message", text: "I see" }, { type: "result", outcome: "completed", summary: "The work is done" }),
  );
  expect(second.proxy.transfers.map(({ operation, execution, status }) => [operation, execution, status])).toEqual([
    ["GET", question.id, 200],
    ["PUT", last.id, 200],
  ]);

  expect(await remote.commits(branch)).toMatchObject([
    { id: last.commit, parents: [commit], executions: [last.id] },
    { id: commit, parents: [base], executions: [question.id] },
    { id: base },
  ]);
  expect(textOf(await remote.readFile(branch, "draft.txt"))).toBe("draft\n");
  expect(textOf(await remote.readFile(branch, "follow-up.txt"))).toBe("more\n");
  expect(await forge.pullRequest(pr)).toMatchObject({ open: true, draft: false, body: FOLLOW_UP, commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_read_pr", "forge_update_pr"]);
  expect(forge.calls.at(-1)?.params).toEqual({ url: pr, draft: false, body: FOLLOW_UP });

  expect((await admin.call("question_list", {})).items).toEqual([]);
  expect((await admin.call("comment_list", { job_id: job.id })).items).toMatchObject([
    { author: "agent", text: ASKED },
    { id: reply_id, author: "admin", text: ANSWER },
  ]);
  await expectGone(run, [...asked.executions, ...executions]);
});

test.each(DRIVERS)("a continuation that failed is resumed from the same reply by yet another worker (%s to %s)", async (one, other) => {
  const { run, admin, remote, forge, startWorker, startDirect, settled, asked, pr, commit, branch } = await askedBy(one);
  const second = await startWorker({ workspaceDriver: other, script: [jobRuns({ steps: [], end: fails("Out of credit") })] });
  const { reply_id, job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: ANSWER });
  const failed = await settled(job_id);
  expect(failed.last).toMatchObject({ worker_id: second.id, result: { reason: "failed", summary: "Out of credit" } });
  expect(await forge.pullRequest(pr)).toMatchObject({ draft: true, body: MESSAGE, commit });
  await second.proxy.goOffline();

  const third = await startDirect({ workspaceDriver: one, script: CONTINUING });
  const again = await admin.call("reply_resume", { reply_id });
  expect(again.job_id).not.toBe(job_id);
  const { job, last, executions } = await settled(again.job_id);
  expect(job).toMatchObject({ status: "completed", reply_id, target_pr: pr });
  expect(last).toMatchObject({ worker_id: third.id, pr, branch, agent_session_id: "asker", workspace: { baseSha: commit } });
  expect(third.runsOf("job", last.id).map(({ mode, reply }) => [mode, reply])).toEqual([
    ["resume", { question_id: "question-1", reply_id, text: ANSWER }],
  ]);
  expect((await remote.commits(branch))[0]).toMatchObject({ id: last.commit, parents: [commit], executions: [last.id] });
  expect(await forge.pullRequest(pr)).toMatchObject({ draft: false, body: FOLLOW_UP, commit: last.commit });
  // It has come to its end, so there is nothing to resume any more.
  await refused(admin.call("reply_resume", { reply_id }), -32010);
  await expectGone(run, [...asked.executions, ...failed.executions, ...executions]);
});
