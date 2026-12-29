import { expect, test } from "bun:test";
import { branchName, commentId, executionId } from "@nirvana/wire";
import { ABORT_LINE, type JobRun, openingLines, type PublishingRun, readAgentEvents } from "../src/index.ts";

const [EXECUTION, WORK] = [executionId("01950000-0000-7000-8000-000000000001"), executionId("01950000-0000-7000-8000-000000000002")];
const JOB: JobRun = { role: "job", execution: EXECUTION, agent: "claude", prompt: "Do\nit" };
const told = (request: JobRun | PublishingRun) => {
  const lines = openingLines(request, "/work", "/sessions");
  // Each command is one line, whatever is in it.
  for (const line of lines) expect(line.indexOf("\n")).toBe(line.length - 1);
  return lines.map((line) => JSON.parse(line));
};
const RUN = { type: "run", agent: "claude", execution_id: EXECUTION, workspace: "/work", session_dir: "/sessions", prompt: "Do\nit" };

test("a new job agent is told no more than there is", () => {
  expect(told(JOB)).toStrictEqual([{ ...RUN, role: "job", mode: "start" }]);
});

test("a resumed job agent gets its session, its settings and the reply, and then the steer", () => {
  const reply = { question_id: "q", reply_id: commentId("01950000-0000-7000-8000-000000000003"), text: "Yes" };
  const request: JobRun = { ...JOB, session: "s", model: "opus", thinkingEffort: "high", reply, steer: "Go on" };
  expect(told(request)).toStrictEqual([
    { ...RUN, role: "job", mode: "resume", session_id: "s", model: "opus", thinking_effort: "high", reply },
    { type: "steer", message: "Go on" },
  ]);
});

test("a publishing agent is told whose work it publishes, and on which branch", () => {
  const branch = branchName("feature");
  const request: PublishingRun = { ...JOB, role: "publishing", workExecution: WORK, branch };
  expect(told(request)).toStrictEqual([{ ...RUN, role: "publishing", mode: "start", work_execution_id: WORK, branch }]);
  expect(JSON.parse(ABORT_LINE)).toEqual({ type: "abort" });
});

test("events are read across chunks, and a line that was cut off is none", async () => {
  const events = [
    { type: "message", text: "é\n" },
    { type: "result", outcome: "completed", summary: "done" },
  ];
  const bytes = new TextEncoder().encode(`${events.map((event) => JSON.stringify(event)).join("\n\n")}\n{"type":"mess`);
  const chunked = async function* (size: number) {
    for (let start = 0; start < bytes.length; start += size) yield bytes.subarray(start, start + size);
  };
  for (const size of [1, 7, bytes.length]) expect<object[]>(await Array.fromAsync(readAgentEvents(chunked(size)))).toEqual(events);
});

test("what comes before a line that is no event is still read", async () => {
  const output = async function* () {
    yield new TextEncoder().encode('{"type":"message","text":"one"}\nnot JSON\n{"type":"message","text":"two"}\n');
  };
  const events = readAgentEvents(output())[Symbol.asyncIterator]();
  expect(await events.next()).toMatchObject({ value: { text: "one" } });
  await expect(events.next()).rejects.toThrow();
});
