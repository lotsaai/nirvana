import type { DurableObjectNamespace, DurableObjectState, Request, Response as WorkerResponse } from "@cloudflare/workers-types";
import { type Attempt, createControlPlane, createMemoryCheckpoints, DEFAULT_LEASES, type JobRecord } from "@nirvana/control-plane";
import { consoleLog, systemTime } from "@nirvana/runtime";
import {
  commentId,
  commitId,
  executionId,
  gitRef,
  idempotencyKey,
  jobId,
  leaseId,
  repositoryUrl,
  timestamp,
  workerId,
} from "@nirvana/wire";
import { drizzle } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "../drizzle/migrations.js";
import { openStorage } from "../src/storage";

const JOB = jobId("01950000-0000-7000-8000-000000000001");
const KEY = idempotencyKey("00000000-0000-4000-8000-000000000001");
const WORKER = workerId("01950000-0000-7000-8000-000000000002");
const LEASE = leaseId("01950000-0000-7000-8000-000000000003");
const EXECUTION = executionId("01950000-0000-7000-8000-000000000004");
const COMMENT = commentId("01950000-0000-7000-8000-000000000005");
const TIME = timestamp("2026-03-04T05:06:07.000Z");
const TEXT = `${"🦀".repeat(570_000)} end`;
const JOB_RECORD: JobRecord = {
  creation: { method: "job_create", key: KEY },
  job: {
    id: JOB,
    title: "Title",
    prompt: `a${TEXT}`,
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
    created_at: TIME,
  },
};
const ATTEMPT: Attempt = {
  id: EXECUTION,
  leaseId: LEASE,
  job: JOB,
  worker: WORKER,
  createdAt: TIME,
  source: null,
  lease: "active",
  expiresAt: TIME,
  lastActivityAt: TIME,
  started: null,
  published: null,
  finished: null,
};
const SECOND = {
  ...ATTEMPT,
  id: executionId("01950000-0000-7000-8000-000000000006"),
  leaseId: leaseId("01950000-0000-7000-8000-000000000007"),
};

export class StorageTestObject {
  constructor(private readonly ctx: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/legacy") {
      const { storage } = this.ctx;
      await migrate(drizzle(storage), { ...migrations, journal: { entries: migrations.journal.entries.slice(0, 1) } });
      const payload = JSON.stringify({
        job: { ...JOB_RECORD.job, prompt: "x".repeat(2_300_000), reply_id: COMMENT },
        method: "reply_resume",
      });
      storage.sql.exec("INSERT INTO jobs (id, status) VALUES (?, 'queued')", JOB);
      for (let offset = 0; offset < payload.length; offset += 250_000) {
        storage.sql.exec("INSERT INTO payload_chunks VALUES ('jobs', ?, ?, ?)", JOB, offset, payload.slice(offset, offset + 250_000));
      }
      storage.sql.exec("INSERT INTO comments (id, job_id) VALUES (?, ?)", COMMENT, JOB);
      storage.sql.exec("INSERT INTO questions VALUES (?, ?, ?)", JOB, COMMENT, JSON.stringify({ isAnswered: true }));
      const { state } = await openStorage(storage);
      return Response.json(
        await state.transaction((r) => ({
          promptLength: r.latestContinuation(COMMENT)?.job.prompt.length,
          open: r.questions(undefined, 1),
        })),
      );
    }
    const { state, identities } = await openStorage(this.ctx.storage);
    switch (pathname) {
      case "/rpc": {
        const control = createControlPlane(
          { adminToken: "test", leases: DEFAULT_LEASES },
          {
            state,
            identities,
            time: systemTime,
            log: consoleLog,
            checkpoints: createMemoryCheckpoints({ secret: new Uint8Array(32), time: systemTime }),
          },
        );
        const result = await control.admin("test", await request.text());
        return new Response(result.text, { status: result.httpStatus });
      }
      case "/pages":
        return Response.json(
          await state.transaction((r) => {
            const jobs = Array.from({ length: 3 }, () => identities.newJobId());
            const workers = Array.from({ length: 3 }, () => identities.newWorkerId());
            const comments = Array.from({ length: 3 }, () => identities.newCommentId());
            for (const id of workers.toReversed()) {
              r.saveWorker({ id, tokenHash: id, host: "machine", version: null, tags: null, capacity: null });
            }
            for (const [i, id] of jobs.toReversed().entries()) {
              const comment = comments[i];
              if (!comment) throw new Error("missing comment");
              r.saveJob({ creation: { method: "job_create", key: undefined }, job: { ...JOB_RECORD.job, id, prompt: "small" } });
              r.saveComment({ id: comment, job_id: id, author: "agent", text: "why?", created_at: TIME });
              r.saveQuestion({
                job: id,
                comment,
                createdAt: TIME,
                isAnswered: i === 1,
                agent: "pi",
                agentSessionId: "one",
                pr: null,
                question: { id: "q", text: "why?", commit: commitId("a".repeat(40)), execution_id: EXECUTION },
              });
            }
            const asking = jobs[1];
            if (!asking) throw new Error("missing asking job");
            const reply = identities.newCommentId();
            r.saveComment({ id: reply, job_id: asking, author: "admin", text: "because", created_at: TIME });
            return { jobs, workers, comments, reply };
          }),
        );
      case "/delete":
        return Response.json(
          await state.transaction((r) => {
            r.saveJob(JOB_RECORD);
            r.deleteJob(JOB);
            const gone = r.job(JOB) === null && r.jobByKey(KEY) === null;
            const replacement = identities.newJobId();
            r.saveJob({ ...JOB_RECORD, job: { ...JOB_RECORD.job, id: replacement, prompt: "replacement" } });
            const reused = r.jobByKey(KEY)?.job.id === replacement;
            r.deleteJob(replacement);
            return { gone, reused };
          }),
        );
      case "/seed":
        await state.transaction((r) => {
          r.saveWorker({ id: WORKER, tokenHash: "hash", host: "machine", version: null, capacity: null, tags: null });
          r.saveJob(JOB_RECORD);
          r.saveAttempt(ATTEMPT);
          r.saveComment({ id: COMMENT, job_id: JOB, author: "agent", text: TEXT, created_at: TIME });
          r.saveQuestion({
            job: JOB,
            comment: COMMENT,
            createdAt: TIME,
            isAnswered: false,
            agent: "pi",
            agentSessionId: "one",
            pr: null,
            question: { id: "q", text: TEXT, commit: commitId("a".repeat(40)), execution_id: EXECUTION },
          });
          r.saveAnnouncements([TIME]);
        });
        return new Response(null, { status: 204 });
      case "/missing-chunks":
      case "/missing-middle-chunk":
      case "/missing-last-chunk": {
        await state.transaction((r) => r.saveJob(JOB_RECORD));
        const sql = this.ctx.storage.sql;
        if (pathname === "/missing-chunks") {
          sql.exec("DELETE FROM payload_chunks WHERE kind = 'jobs' AND id = ?", JOB);
        } else {
          const order = pathname === "/missing-middle-chunk" ? "ORDER BY offset LIMIT 1 OFFSET 1" : "ORDER BY offset DESC LIMIT 1";
          sql.exec(
            `DELETE FROM payload_chunks WHERE kind = 'jobs' AND id = ? AND offset = (
              SELECT offset FROM payload_chunks WHERE kind = 'jobs' AND id = ? ${order}
            )`,
            JOB,
            JOB,
          );
        }
        try {
          return Response.json(await state.transaction((r) => r.job(JOB)));
        } catch (error) {
          if (!(error instanceof Error)) throw error;
          return new Response(error.message, { status: 500 });
        }
      }
      case "/conflict":
        try {
          await state.transaction((r) => {
            r.saveJob({ ...JOB_RECORD, job: { ...JOB_RECORD.job, status: "leased", prompt: "short" } });
            r.saveAttempt(SECOND);
          });
          return new Response(null, { status: 204 });
        } catch {
          return new Response(null, { status: 409 });
        }
      case "/thenable":
        try {
          await state.transaction((r) => {
            r.saveAnnouncements([]);
            return Promise.resolve();
          });
          return new Response(null, { status: 204 });
        } catch {
          return new Response(null, { status: 409 });
        }
      case "/reassign":
        await state.transaction((r) => {
          r.saveAttempt({ ...ATTEMPT, lease: "reassigned" });
          r.saveAttempt(SECOND);
          r.saveJob({ ...JOB_RECORD, job: { ...JOB_RECORD.job, status: "leased", prompt: "short" } });
        });
        return new Response(null, { status: 204 });
      case "/inspect":
        return Response.json(
          await state.transaction((r) => ({
            worker: r.workerByTokenHash("hash")?.host,
            queued: r.jobsWithStatus(["queued"]).map(({ job }) => job.status),
            leased: r.jobsWithStatus(["leased"]).map(({ job }) => job.status),
            large: r.jobByKey(KEY)?.job.prompt === JOB_RECORD.job.prompt,
            short: r.jobByKey(KEY)?.job.prompt === "short",
            lease: r.attemptByLease(LEASE)?.lease,
            attempts: r
              .attemptsOf(JOB)
              .map(({ lease }) => lease)
              .toSorted(),
            unreleased: r.unreleasedAttempts().map(({ leaseId: id }) => id),
            comments: r.commentsOf(JOB, undefined, 1).some(({ text }) => text === TEXT),
            question: r.question(JOB)?.question.text === TEXT,
            announced: r.announcements(),
          })),
        );
      case "/before":
      case "/after": {
        const now = Date.now;
        const before = new URL(request.url).pathname === "/before";
        Date.now = () => (before ? 1_800_000_000_000 : 1_700_000_000_000);
        try {
          const ids = await state.transaction(() => [identities.newJobId(), identities.newSubscriptionId()]);
          return Response.json({ ids: [...ids, identities.newWorkerId()], token: identities.newWorkerToken() });
        } finally {
          Date.now = now;
        }
      }
      default:
        return new Response(null, { status: 404 });
    }
  }
}

export default {
  fetch(request: Request, { STORAGE }: { readonly STORAGE: DurableObjectNamespace }): Promise<WorkerResponse> {
    return STORAGE.get(STORAGE.idFromName("storage-test")).fetch(request);
  },
};
