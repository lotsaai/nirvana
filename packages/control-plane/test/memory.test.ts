import { expect, test } from "bun:test";
import { commentId, commitId, executionId, gitRef, idempotencyKey, jobId, repositoryUrl, timestamp } from "@nirvana/wire";
import { createMemoryState, type JobRecord } from "../src/index.ts";

const id = jobId("01950000-0000-7000-8000-000000000001");
const key = idempotencyKey("00000000-0000-4000-8000-000000000001");
const created = timestamp("2026-03-04T05:06:07.000Z");
const row: JobRecord = {
  creation: { method: "job_create", key },
  job: {
    id,
    title: "Title",
    prompt: "Prompt",
    repo: repositoryUrl("https://example.test/a.git"),
    base_ref: gitRef("main"),
    target_branch: null,
    target_pr: null,
    required_tags: {},
    model: null,
    thinking_effort: null,
    priority: 50,
    weight: 1,
    idle_timeout: 60,
    reply_id: null,
    status: "queued",
    created_at: created,
  },
};

test("commits and rolls back the job, its key and its unfinished index together", async () => {
  const state = createMemoryState();
  await state.transaction((r) => r.saveJob(row));
  await expect(
    state.transaction((r) => {
      r.deleteJob(id);
      throw new Error("rollback");
    }),
  ).rejects.toThrow("rollback");
  await state.transaction((r) => {
    expect(r.jobByKey(key)).toEqual(row);
    expect(r.jobsWithStatus(["queued"])).toEqual([row]);
    const ended = { ...row, job: { ...row.job, status: "completed" as const } };
    r.saveJob(ended);
    expect(r.jobsWithStatus(["queued"])).toEqual([]);
    expect(r.jobsWithStatus(["queued", "completed"])).toEqual([ended]);
    expect(r.jobByKey(key)).toEqual(ended);
    r.deleteJob(id);
    expect(r.jobs(undefined, 1)).toEqual([]);
    expect(r.jobByKey(key)).toBeNull();
    r.saveJob(row);
    r.deleteJob(id);
    expect(r.jobsWithStatus(["queued"])).toEqual([]);
  });
});

test("comments, questions and announcement history persist only on commit", async () => {
  const state = createMemoryState();
  const comment = {
    id: commentId("01950000-0000-7000-8000-000000000002"),
    job_id: id,
    author: "agent" as const,
    text: "What?",
    created_at: created,
  };
  const question = {
    job: id,
    comment: comment.id,
    createdAt: created,
    isAnswered: false,
    agent: "pi",
    agentSessionId: "one",
    pr: null,
    question: {
      id: "q",
      text: comment.text,
      commit: commitId("a".repeat(40)),
      execution_id: executionId("01950000-0000-7000-8000-000000000003"),
    },
  };
  await state.transaction((r) => {
    r.saveJob(row);
    r.saveComment(comment);
    r.saveQuestion(question);
    r.saveAnnouncements([created]);
  });
  await expect(
    state.transaction((r) => {
      r.saveQuestion({ ...question, isAnswered: true });
      r.saveAnnouncements([]);
      r.saveComment({ ...comment, text: "lost" });
      return Promise.resolve(1);
    }),
  ).rejects.toThrow("cannot wait");
  await state.transaction((r) => {
    expect(r.commentsOf(id, undefined, 1)).toEqual([comment]);
    expect(r.commentsOf(jobId("01950000-0000-7000-8000-000000000004"), undefined, 1)).toEqual([]);
    expect(r.comment(comment.id)).toEqual(comment);
    expect(r.questions(undefined, 1)).toEqual([question]);
    expect(r.question(id)).toEqual(question);
    expect(r.announcements()).toEqual([created]);
  });
});

test("even empty scans and writes reject use of expired transaction handles", async () => {
  const state = createMemoryState();
  const records = await state.transaction((r) => r);
  expect(() => records.attemptsOf(id)).toThrow("transaction has ended");
  expect(() => records.unreleasedAttempts()).toThrow("transaction has ended");
  expect(() => records.job(id)).toThrow("transaction has ended");
  expect(() => records.saveJob(row)).toThrow("transaction has ended");
  expect(await state.transaction((r) => r.jobs(undefined, 1))).toEqual([]);
});
