import { expect, test } from "bun:test";
import { encodeDef } from "@nirvana/wire";
import type { AgentEvent } from "@nirvana/wire";
import type { Checkpoint } from "../src/checkpoint.ts";
import { refused, TAGS } from "../src/plane.ts";
import { ASKED, MAIN, MESSAGE, PUBLISH, asks, commits, done, fails, jobRuns, publisherRuns, say, session, writes } from "../src/script.ts";
import { FOREVER, branchIn, checkpointOf, eventsOf, useWorlds, textOf } from "../src/world.ts";

const startWorld = useWorlds();
const FOLLOW_UP = "Finish the draft\n\nWith the answer";
const ANSWER = "The first.\nAnd now.";
const SESSION = "asker.jsonl";
/** What a harness keeps next to its session, with bytes that a careless copy would change. */
const TOOL_OUTPUT = { path: "asker/tool-results/call 1.bin", content: Uint8Array.of(0, 1, 0xff, 0xfe, 0xc3, 13, 10, 13, 10, 0x80) };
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
async function askedBy() {
  const world = await startWorld();
  const asker = await world.startWorker({ tags: { ...TAGS, agents: ["claude"] }, script: ASKING });
  const asked = await world.settled(await world.create());
  await asker.network.goOffline();
  const { pr, commit } = asked.last;
  if (!pr || !commit) throw new Error("expected a draft");
  // The baseline of what a continuation has to restore: the very text, options and order that the agent gave.
  const original = await checkpointOf(asker, asked.last.id);
  if (asks.kind !== "emit") throw new Error("expected a question");
  expect([...original.transcript.keys()].toSorted()).toEqual([SESSION, TOOL_OUTPUT.path]);
  expect(Buffer.from(original.transcript.get(TOOL_OUTPUT.path) ?? []).equals(TOOL_OUTPUT.content)).toBe(true);
  expect(textOf(original.transcript.get(SESSION) ?? null)).toBe(
    linesOf({ type: "status", status: "session_started", session_id: "asker" }, { type: "message", text: "Hm" }, asks.event),
  );
  return { ...world, asked, original, pr, commit, branch: branchIn(asked.last) };
}

test("a reply is taken up by another worker, which completes the draft", async () => {
  const { admin, remote, base, forge, startWorker, settled, asked, original, pr, commit, branch, expectGone } = await askedBy();
  const { job, last: question } = asked;
  expect(job.status).toBe("input_required");
  expect(forge.pullRequest(pr)).toMatchObject({ open: true, draft: true, branch, base: MAIN, body: MESSAGE, commit });
  const { items: open } = await admin.call("question_list", {});
  expect(open).toMatchObject([{ job_id: job.id, question_id: "question-1", text: ASKED }]);
  expect((await admin.call("comment_list", { job_id: job.id })).items).toMatchObject([{ author: "agent", text: ASKED }]);

  // By itself it would run pi, in which the session cannot go on.
  const second = await startWorker({ tags: { ...TAGS, agents: ["pi", "claude"] }, script: CONTINUING });
  const { reply_id, job_id } = await admin.call("question_reply", { job_id: job.id, text: ANSWER });
  const { job: continuation, last, executions } = await settled(job_id);
  expect(continuation).toMatchObject({ status: "completed", reply_id, target_pr: pr, required_tags: { agents: ["claude"] } });
  expect(last).toMatchObject({ worker_id: second.id, pr, branch, agent: "claude", agent_session_id: "asker" });
  expect(last.workspace).toMatchObject({ branch, baseSha: commit });
  const reply = { question_id: "question-1", reply_id, text: ANSWER };
  expect(second.machine.jobRunsOf(last.id)).toStrictEqual([
    { role: "job", execution: last.id, agent: "claude", prompt: "Do it", session: "asker", reply },
  ]);
  const continued = await checkpointOf(second, last.id);
  expect(eventsOf(continued)).toEqual(["status", "message", "question", "message", "result"]);
  expect(addedTo(original, continued)).toBe(
    linesOf({ type: "message", text: "I see" }, { type: "result", outcome: "completed", summary: "The work is done" }),
  );
  expect(second.machine.transfers.map(({ operation, execution, status }) => [operation, execution, status])).toEqual([
    ["GET", question.id, 200],
    ["PUT", last.id, 200],
  ]);

  expect(remote.history(branch)).toMatchObject([
    { id: last.commit, parents: [commit], executions: [last.id] },
    { id: commit, parents: [base], executions: [question.id] },
    { id: base },
  ]);
  expect(remote.readFile(branch, "draft.txt")).toBe("draft\n");
  expect(remote.readFile(branch, "follow-up.txt")).toBe("more\n");
  expect(forge.pullRequest(pr)).toMatchObject({ open: true, draft: false, body: FOLLOW_UP, commit: last.commit });
  expect(forge.calls.map(({ method }) => method)).toEqual(["forge_create_pr", "forge_read_pr", "forge_update_pr"]);
  expect(forge.calls.at(-1)?.params).toEqual({ url: pr, draft: false, body: FOLLOW_UP });

  expect((await admin.call("question_list", {})).items).toEqual([]);
  expect((await admin.call("comment_list", { job_id: job.id })).items).toMatchObject([
    { author: "agent", text: ASKED },
    { id: reply_id, author: "admin", text: ANSWER },
  ]);
  await expectGone(...[...asked.executions, ...executions].map(({ id }) => id));
});

test("a continuation that failed is resumed from the same reply by yet another worker", async () => {
  const { admin, remote, forge, startWorker, settled, asked, pr, commit, branch, expectGone } = await askedBy();
  const second = await startWorker({ script: [jobRuns({ steps: [], end: fails("Out of credit") })] });
  const { reply_id, job_id } = await admin.call("question_reply", { job_id: asked.job.id, text: ANSWER });
  const failed = await settled(job_id);
  expect(failed.last).toMatchObject({ worker_id: second.id, result: { reason: "failed", summary: "Out of credit" } });
  expect(forge.pullRequest(pr)).toMatchObject({ draft: true, body: MESSAGE, commit });
  second.network.goOffline();

  const third = await startWorker({ script: CONTINUING });
  const again = await admin.call("reply_resume", { reply_id });
  expect(again.job_id).not.toBe(job_id);
  const { job, last, executions } = await settled(again.job_id);
  expect(job).toMatchObject({ status: "completed", reply_id, target_pr: pr });
  expect(last).toMatchObject({ worker_id: third.id, pr, branch, agent_session_id: "asker", workspace: { baseSha: commit } });
  expect(third.machine.jobRunsOf(last.id).map(({ session: resumed, reply }) => [resumed, reply])).toEqual([
    ["asker", { question_id: "question-1", reply_id, text: ANSWER }],
  ]);
  expect(remote.history(branch)[0]).toMatchObject({ id: last.commit, parents: [commit], executions: [last.id] });
  expect(forge.pullRequest(pr)).toMatchObject({ draft: false, body: FOLLOW_UP, commit: last.commit });
  // It has come to its end, so there is nothing to resume any more.
  await refused(admin.call("reply_resume", { reply_id }), -32010);
  await expectGone(...[...asked.executions, ...failed.executions, ...executions].map(({ id }) => id));
});

test("the draft publisher hands the author's question and session to a third worker", async () => {
  const { startWorker, create, statusIs, executionOf, settled, admin, forge, remote, expireLease } = await startWorld({
    leaseTtlSeconds: 1,
  });
  const first = await startWorker({ script: ASKING });
  first.network.failNext("job_publishing", { kind: "hold_response", until: FOREVER });
  const job = await create();
  await statusIs(job, "publishing");
  const original = await executionOf(job);
  const stored = await checkpointOf(first, original.id);
  first.daemon.kill();
  await expireLease(job);
  const second = await startWorker({ script: [] });
  const { last } = await settled(job);
  expect(last).toMatchObject({
    worker_id: second.id,
    result: { reason: "input_required", question: { execution_id: original.id, text: ASKED } },
  });
  if (!last.pr || !last.commit) throw new Error("no draft");
  const branch = branchIn(original);
  expect(forge.pullRequest(last.pr)).toMatchObject({ draft: true, commit: last.commit, branch });
  await second.daemon.stop();
  const { job_id, reply_id } = await admin.call("question_reply", { job_id: job, text: ANSWER });
  const third = await startWorker({ script: CONTINUING });
  const { last: continued } = await settled(job_id);
  expect(continued).toMatchObject({
    worker_id: third.id,
    pr: last.pr,
    branch,
    result: { reason: "completed" },
    workspace: { baseSha: last.commit },
  });
  expect(third.machine.transfers.map((t) => [t.operation, t.execution])).toEqual([
    ["GET", original.id],
    ["PUT", continued.id],
  ]);
  expect(third.machine.jobRunsOf(continued.id)).toMatchObject([
    { session: "asker", reply: { reply_id, text: ANSWER, question_id: "question-1" } },
  ]);
  expect(addedTo(stored, await checkpointOf(third, continued.id))).toContain("I see");
  expect(remote.readFile(branch, "draft.txt")).toBe("draft\n");
  expect(remote.readFile(branch, "follow-up.txt")).toBe("more\n");
  expect(forge.pullRequest(last.pr)).toMatchObject({ draft: false, commit: continued.commit, body: FOLLOW_UP });
  expect(forge.calls.filter((c) => c.method === "forge_create_pr")).toHaveLength(1);
  expect(forge.calls.filter((c) => c.method === "forge_update_pr")).toHaveLength(1);
});

test("a continuation cancelled before its agent starts does not re-upload the asking transcript", async () => {
  const { admin, startWorker, settled, until, asked } = await askedBy();
  const reply = await admin.call("question_reply", { job_id: asked.job.id, text: ANSWER });
  const hold = Promise.withResolvers<null>();
  const second = await startWorker({
    tags: { ...TAGS, agents: ["claude"] },
    faults: ({ machine }) => machine.failNext("environment.reserve", { until: hold.promise }),
  });
  await until("transcript restored", () => (second.machine.countOf("environment.restoreSession") === 1 ? true : null));
  const renewals = second.network.callsOf("lease_renew").length;
  await admin.call("job_cancel", { job_id: reply.job_id });
  await until("cancel observed", () => (second.network.callsOf("lease_renew").length > renewals ? true : null));
  hold.resolve(null);
  const { last } = await settled(reply.job_id);
  expect(last.result?.reason).toBe("cancelled");
  expect(second.machine.transfers.map((t) => [t.operation, t.execution])).toEqual([["GET", asked.last.id]]);
});
