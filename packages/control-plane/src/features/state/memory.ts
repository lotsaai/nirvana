import type { Comment, CommentId, ExecutionId, IdempotencyKey, JobId, JobStatus, LeaseId, Timestamp, WorkerId } from "@nirvana/wire";
import { compareIds } from "../../lib/pages.ts";
import type { JobRecord } from "../jobs";
import type { Attempt } from "../leases";
import type { StoredQuestion } from "../questions";
import type { Worker } from "../workers";
import { isThenable } from "./thenable.ts";
import type { ControlRecords, ControlState } from "./types.ts";

const ENDED: ReadonlySet<JobStatus> = new Set<JobStatus>(["completed", "failed", "cancelled", "input_required"]);

function ordered<T>(rows: IteratorObject<T>, id: (row: T) => string, after: string | undefined, limit: number): T[] {
  const remaining = after === undefined ? rows : rows.filter((row) => id(row) > after);
  return remaining
    .toArray()
    .sort((a, b) => compareIds(id(a), id(b)))
    .slice(0, limit);
}

/** Keeps everything in this process, and loses it with the process. Records are never changed in place. */
export function createMemoryState(): ControlState {
  const workers = new Map<WorkerId, Worker>();
  const workersByToken = new Map<string, WorkerId>();
  const jobs = new Map<JobId, JobRecord>();
  /** The jobs that have not ended, which are few among all that are kept. */
  const unfinished = new Map<JobId, JobRecord>();
  const jobsByKey = new Map<IdempotencyKey, JobId>();
  const attempts = new Map<ExecutionId, Attempt>();
  const attemptsByLease = new Map<LeaseId, ExecutionId>();
  const attemptsByJob = new Map<JobId, readonly ExecutionId[]>();
  /** At most one for each job. */
  const unreleased = new Map<JobId, ExecutionId>();
  const comments = new Map<CommentId, Comment>();
  const questions = new Map<JobId, StoredQuestion>();
  const announced = new Map<"times", readonly Timestamp[]>();

  /** The records of one transaction. What undoes its changes is added to `undo`. */
  function open(undo: (() => void)[], isOpen: () => boolean): ControlRecords {
    const requireOpen = (): void => {
      if (!isOpen()) throw new Error("the transaction has ended");
    };
    const read = <T>(value: T): T => {
      requireOpen();
      return value;
    };
    const put = <K, V>(map: Map<K, V>, key: K, value: V | null): void => {
      requireOpen();
      const previous = map.get(key);
      undo.push(() => (previous === undefined ? map.delete(key) : map.set(key, previous)));
      if (value === null) map.delete(key);
      else map.set(key, value);
    };
    const attempt = (id: ExecutionId | undefined): Attempt | null => read((id && attempts.get(id)) ?? null);
    const present = (ids: Iterable<ExecutionId>): readonly Attempt[] => read([...ids].flatMap((id) => attempts.get(id) ?? []));
    const job = (id: JobId | undefined): JobRecord | null => read((id && jobs.get(id)) ?? null);

    return {
      worker: (id) => read(workers.get(id) ?? null),
      workerByTokenHash(hash) {
        const id = workersByToken.get(hash);
        return read((id && workers.get(id)) ?? null);
      },
      workers: (after, limit) => ordered(read(workers.values()), (worker) => worker.id, after, limit),
      saveWorker(worker) {
        put(workers, worker.id, worker);
        put(workersByToken, worker.tokenHash, worker.id);
      },

      job,
      jobByKey: (key) => job(jobsByKey.get(key)),
      latestContinuation(reply) {
        let latest: JobRecord | null = null;
        for (const record of read(jobs.values())) {
          if (record.job.reply_id === reply && (!latest || record.job.id > latest.job.id)) latest = record;
        }
        return latest;
      },
      jobs: (after, limit) => ordered(read(jobs.values()), (record) => record.job.id, after, limit),
      jobsWithStatus(statuses) {
        const source = statuses.some((status) => ENDED.has(status)) ? jobs : unfinished;
        return read([...source.values()].filter((record) => statuses.includes(record.job.status)));
      },
      saveJob(record) {
        const { id, status } = record.job;
        put(jobs, id, record);
        put(unfinished, id, ENDED.has(status) ? null : record);
        if (record.creation.key) put(jobsByKey, record.creation.key, id);
      },
      deleteJob(id) {
        const key = jobs.get(id)?.creation.key;
        put(jobs, id, null);
        put(unfinished, id, null);
        if (key) put(jobsByKey, key, null);
      },

      attempt,
      attemptByLease: (id) => attempt(attemptsByLease.get(id)),
      attemptsOf: (id) => present(attemptsByJob.get(id) ?? []),
      unreleasedAttempts: () => present(unreleased.values()),
      saveAttempt(saved) {
        const { id, job: jobId, leaseId, lease } = saved;
        if (!attempts.has(id)) {
          put(attemptsByLease, leaseId, id);
          put(attemptsByJob, jobId, [...(attemptsByJob.get(jobId) ?? []), id]);
        }
        put(attempts, id, saved);
        if (lease === "active" || lease === "expired") put(unreleased, jobId, id);
        else if (unreleased.get(jobId) === id) put(unreleased, jobId, null);
      },

      comment: (id) => read(comments.get(id) ?? null),
      commentsOf: (id, after, limit) =>
        ordered(
          read(comments.values()).filter((comment) => comment.job_id === id),
          (comment) => comment.id,
          after,
          limit,
        ),
      saveComment: (comment) => put(comments, comment.id, comment),
      question: (id) => read(questions.get(id) ?? null),
      questions: (after, limit) =>
        ordered(
          read(questions.values()).filter((question) => !question.isAnswered),
          (question) => question.comment,
          after,
          limit,
        ),
      saveQuestion: (question) => put(questions, question.job, question),

      announcements: () => read(announced.get("times") ?? []),
      saveAnnouncements: (times) => put(announced, "times", times),
    };
  }

  return {
    // Nothing in here waits, so no other transaction comes in between.
    async transaction(operation) {
      const undo: (() => void)[] = [];
      let isOpen = true;
      try {
        const result = operation(open(undo, () => isOpen));
        if (isThenable(result)) throw new Error("a transaction cannot wait for anything");
        return result;
      } catch (error) {
        for (const step of undo.toReversed()) step();
        throw error;
      } finally {
        isOpen = false;
      }
    },
  };
}
