import { expect, test } from "bun:test";
import { restoreRecords } from "../src/index.ts";
import { EARLIER, execution, runs } from "./earlier-record.ts";

const { lease_id } = EARLIER.grant;
const restored = (...records: readonly object[]) =>
  restoreRecords(records.map((record, index) => ({ name: `record ${index}`, text: JSON.stringify(record) })));

test("a running execution of the version before keeps its workspace and its report, and is handed over", () => {
  const { records, earlier } = restored(EARLIER);
  expect(records).toMatchObject([
    {
      format: 2,
      jobRun: { ref: `${execution}/job/earlier` },
      publishingRun: null,
      job: runs,
      workspace: EARLIER.workspace,
      settlement: null,
      unanswered: {
        method: "job_started",
        params: { key: EARLIER.keys.started, execution_id: execution, lease_id, agent: "pi", agent_session_id: "session" },
      },
    },
  ]);
  expect(earlier).toEqual([EARLIER]);
  // Once it is saved, it is a record like any other.
  expect(restored(...records)).toEqual({ records, earlier: [] });
});

test("a settled execution of the version before only has its last report left", () => {
  const result = { reason: "failed", summary: "why", usage: runs.usage } as const;
  expect(restored({ ...EARLIER, process: null, isReported: true, result }).records).toMatchObject([
    { unanswered: null, settlement: { key: EARLIER.keys.finished, execution_id: execution, lease_id, result } },
  ]);
});

test("a checkpoint that was uploaded and not reported is reported first", () => {
  const publication = { ...EARLIER.publication, isUploaded: true };
  expect(restored({ ...EARLIER, isReported: true, publication }).records).toMatchObject([
    { unanswered: { method: "job_publishing", params: { key: EARLIER.keys.publishing, execution_id: execution, lease_id } } },
  ]);
});

test("a workspace that was not ready is made again, and nothing was started in it", () => {
  const job = { ...runs, sessionId: null };
  expect(restored({ ...EARLIER, isWorkspaceReady: false, job }).records).toMatchObject([{ workspace: null, unanswered: null }]);
});

test("work that was with the publishing agent keeps its snapshot and that agent", () => {
  const publisher = { ...runs, sessionId: "publisher" };
  const job = { ...runs, end: { kind: "completed", summary: "done" } };
  const publication = { ...EARLIER.publication, snapshot: "tree-before-the-publisher", publisher };
  expect(restored({ ...EARLIER, isReported: true, job, publication }).records).toMatchObject([
    {
      baseline: { ref: "tree-before-the-publisher", facts: null },
      jobRun: null,
      publishingRun: { ref: `${execution}/publishing/earlier` },
      publication: { publisher, message: null },
      unanswered: null,
      settlement: null,
    },
  ]);
});

test("one record of a later version, or of something else, refuses all of them", () => {
  for (const wrong of [{ ...EARLIER, format: 3 }, {}])
    expect(() => restored(EARLIER, wrong)).toThrow("record 1 was not written by this version");
});
