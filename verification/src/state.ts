import {
  type Attempt,
  type ControlRecords,
  type ControlState,
  isThenable,
  type JobRecord,
  type StoredQuestion,
  type Worker as WorkerRecord,
} from "@nirvana/control-plane";
import type { Comment, Timestamp } from "@nirvana/wire";

interface Tables {
  readonly workers: Map<string, WorkerRecord>;
  readonly jobs: Map<string, JobRecord>;
  readonly attempts: Map<string, Attempt>;
  readonly comments: Map<string, Comment>;
  readonly questions: Map<string, StoredQuestion>;
  announcements: readonly Timestamp[];
}

/** A write that was asked for in a transaction, as it was asked for. */
export type Write =
  | { readonly kind: "worker"; readonly value: WorkerRecord }
  | { readonly kind: "job"; readonly value: JobRecord }
  | { readonly kind: "attempt"; readonly value: Attempt }
  | { readonly kind: "comment"; readonly value: Comment }
  | { readonly kind: "question"; readonly value: StoredQuestion }
  | { readonly kind: "announcements"; readonly value: readonly Timestamp[] }
  | { readonly kind: "deleted_job"; readonly value: string };

/** The storage of the control plane, as the test controls it. */
export interface ObservedState extends ControlState {
  /** The writes of the transactions that were kept, in order. */
  readonly committed: readonly Write[];
  /** The next transaction that writes anything is not kept. */
  failNextCommit(error: Error): void;
  assertCommitted(): void;
}

/** Records in isolated snapshots. A transaction works on a copy, which replaces the records as a whole or not at all. */
export function createState(): ObservedState {
  let commitFailure: Error | null = null;
  const committed: Write[] = [];
  let tables: Tables = {
    workers: new Map(),
    jobs: new Map(),
    attempts: new Map(),
    comments: new Map(),
    questions: new Map(),
    announcements: [],
  };

  function recordsOf(draft: Tables, writes: Write[], requireOpen: () => void): ControlRecords {
    const copy = <T>(value: T): T => {
      requireOpen();
      return structuredClone(value);
    };
    const find = <T>(table: ReadonlyMap<string, T>, accepts: (item: T) => boolean): readonly T[] =>
      copy([...table.values()].filter(accepts).reverse());
    const first = <T>(items: readonly T[]): T | null => items[0] ?? null;
    function ordered<T>(rows: IteratorObject<T>, id: (row: T) => string, after: string | undefined, limit: number): T[] {
      const remaining = after === undefined ? rows : rows.filter((row) => id(row) > after);
      return copy(
        remaining
          .toArray()
          .sort((a, b) => {
            const left = id(a);
            const right = id(b);
            if (left === right) return 0;
            return left < right ? -1 : 1;
          })
          .slice(0, limit),
      );
    }
    return {
      worker: (id) => copy(draft.workers.get(id) ?? null),
      workerByTokenHash: (hash) => first(find(draft.workers, ({ tokenHash }) => tokenHash === hash)),
      workers: (after, limit) => ordered(draft.workers.values(), (worker) => worker.id, after, limit),
      saveWorker(worker) {
        writes.push({ kind: "worker", value: copy(worker) });
        draft.workers.set(worker.id, copy(worker));
      },
      job: (id) => copy(draft.jobs.get(id) ?? null),
      jobByKey: (key) => first(find(draft.jobs, ({ creation }) => creation.key === key)),
      latestContinuation(reply) {
        const matches = draft.jobs.values().filter(({ job }) => job.reply_id === reply);
        return copy(matches.reduce<JobRecord | null>((last, row) => (last && last.job.id > row.job.id ? last : row), null));
      },
      jobs: (after, limit) => ordered(draft.jobs.values(), (record) => record.job.id, after, limit),
      jobsWithStatus: (statuses) => find(draft.jobs, ({ job }) => statuses.includes(job.status)),
      saveJob(record) {
        const key = record.creation.key;
        if (key !== undefined && [...draft.jobs.values()].some((r) => r.job.id !== record.job.id && r.creation.key === key))
          throw new Error("duplicate job key");
        writes.push({ kind: "job", value: copy(record) });
        draft.jobs.set(record.job.id, copy(record));
      },
      deleteJob(id) {
        requireOpen();
        writes.push({ kind: "deleted_job", value: id });
        draft.jobs.delete(id);
      },
      attempt: (id) => copy(draft.attempts.get(id) ?? null),
      attemptByLease: (id) => first(find(draft.attempts, ({ leaseId: lease }) => lease === id)),
      attemptsOf: (id) => find(draft.attempts, ({ job }) => job === id),
      unreleasedAttempts: () => find(draft.attempts, ({ lease }) => lease === "active" || lease === "expired"),
      saveAttempt(attempt) {
        for (const other of draft.attempts.values()) {
          if (other.id === attempt.id) continue;
          if (other.leaseId === attempt.leaseId) throw new Error("duplicate lease id");
          if (
            other.job === attempt.job &&
            (other.lease === "active" || other.lease === "expired") &&
            (attempt.lease === "active" || attempt.lease === "expired")
          )
            throw new Error("multiple unreleased leases on a job");
        }
        writes.push({ kind: "attempt", value: copy(attempt) });
        draft.attempts.set(attempt.id, copy(attempt));
      },
      comment: (id) => copy(draft.comments.get(id) ?? null),
      commentsOf: (id, after, limit) =>
        ordered(
          draft.comments.values().filter(({ job_id }) => job_id === id),
          (comment) => comment.id,
          after,
          limit,
        ),
      saveComment(comment) {
        writes.push({ kind: "comment", value: copy(comment) });
        draft.comments.set(comment.id, copy(comment));
      },
      question: (id) => copy(draft.questions.get(id) ?? null),
      questions: (after, limit) =>
        ordered(
          draft.questions.values().filter(({ isAnswered }) => !isAnswered),
          (question) => question.comment,
          after,
          limit,
        ),
      saveQuestion(question) {
        writes.push({ kind: "question", value: copy(question) });
        draft.questions.set(question.job, copy(question));
      },
      announcements: () => copy(draft.announcements),
      saveAnnouncements(times) {
        writes.push({ kind: "announcements", value: copy(times) });
        draft.announcements = copy(times);
      },
    };
  }

  return {
    committed,
    assertCommitted() {
      if (commitFailure) throw new Error("unused failNextCommit", { cause: commitFailure });
    },
    failNextCommit(error) {
      this.assertCommitted();
      commitFailure = error;
    },
    async transaction(operation) {
      const draft = structuredClone(tables);
      const writes: Write[] = [];
      let isOpen = true;
      const requireOpen = () => {
        if (!isOpen) throw new Error("records were used after their transaction");
      };
      try {
        const result = operation(recordsOf(draft, writes, requireOpen));
        if (isThenable(result)) throw new Error("a transaction returned a promise");
        if (commitFailure && writes.length > 0) {
          const failure = commitFailure;
          commitFailure = null;
          throw failure;
        }
        tables = draft;
        committed.push(...writes);
        return result;
      } finally {
        isOpen = false;
      }
    },
  };
}
