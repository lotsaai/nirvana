import type { Attempt, ControlRecords, JobRecord, StoredQuestion, Worker } from "@nirvana/control-plane";
import type { Comment, Timestamp } from "@nirvana/wire";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import type { DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { announcements, attempts, comments, isUnreleased, jobs, payloadChunks, questions, workers } from "./schema.ts";

// Cloudflare limits each SQLite row to 2 MB. A chunk takes at most 768 KiB as UTF-8.
const CHUNK_LENGTH = 256 * 1024;

type Kind = typeof payloadChunks.$inferInsert.kind;
interface Payloads {
  workers: { id: Worker["id"]; payload: Worker };
  jobs: { id: JobRecord["job"]["id"]; payload: { job: JobRecord["job"]; method: JobRecord["creation"]["method"] } };
  attempts: { id: Attempt["id"]; payload: Attempt };
  comments: { id: Comment["id"]; payload: Comment };
  questions: { id: StoredQuestion["job"]; payload: StoredQuestion };
  announcements: { id: "1"; payload: readonly Timestamp[] };
}

interface PayloadRow<K extends Kind> {
  readonly id: Payloads[K]["id"];
  readonly payload: string | null;
}

export function openRecords(database: DrizzleSqliteDODatabase, isOpen: () => boolean): ControlRecords {
  const db = (): DrizzleSqliteDODatabase => {
    if (!isOpen()) throw new Error("the transaction has ended");
    return database;
  };
  const chunksOf = <K extends Kind>(kind: K, id: Payloads[K]["id"]) => and(eq(payloadChunks.kind, kind), eq(payloadChunks.id, id));
  const deleteChunks = <K extends Kind>(kind: K, id: Payloads[K]["id"]): void => {
    db().delete(payloadChunks).where(chunksOf(kind, id)).run();
  };
  const read = <K extends Kind>(kind: K, row: PayloadRow<NoInfer<K>>): Payloads[K]["payload"] => {
    if (row.payload !== null) return JSON.parse(row.payload);
    const chunks = db()
      .select({ offset: payloadChunks.offset, part: payloadChunks.part })
      .from(payloadChunks)
      .where(chunksOf(kind, row.id))
      .orderBy(payloadChunks.offset)
      .all();
    if (chunks.length === 0) throw new Error(`missing payload chunks for ${kind} ${row.id}`);
    let payload = "";
    for (const { offset, part } of chunks) {
      if (offset !== payload.length) throw new Error(`payload chunk gap for ${kind} ${row.id} at offset ${payload.length}`);
      payload += part;
    }
    try {
      return JSON.parse(payload);
    } catch (cause) {
      throw new Error(`invalid chunked payload for ${kind} ${row.id}`, { cause });
    }
  };
  const find = <K extends Kind>(kind: K, row: PayloadRow<NoInfer<K>> | undefined): Payloads[K]["payload"] | null =>
    row ? read(kind, row) : null;
  const readJob = (row: typeof jobs.$inferSelect): JobRecord => {
    const { job, method } = read("jobs", row);
    return { job, creation: { method, key: row.key ?? undefined } };
  };
  const save = <K extends Kind>(
    kind: K,
    id: Payloads[K]["id"],
    record: Payloads[K]["payload"],
    write: (payload: string | null) => void,
  ): void => {
    const json = JSON.stringify(record);
    const fits = json.length <= CHUNK_LENGTH;
    write(fits ? json : null);
    deleteChunks(kind, id);
    if (fits) return;
    for (let offset = 0; offset < json.length;) {
      let end = offset + CHUNK_LENGTH;
      // Keep a UTF-16 surrogate pair together when passing its bytes to SQLite.
      const last = json.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
      db()
        .insert(payloadChunks)
        .values({ kind, id, offset, part: json.slice(offset, end) })
        .run();
      offset = end;
    }
  };

  return {
    worker: (id) => find("workers", db().select().from(workers).where(eq(workers.id, id)).get()),
    workerByTokenHash: (hash) => find("workers", db().select().from(workers).where(eq(workers.tokenHash, hash)).get()),
    workers: (after, limit) =>
      db()
        .select()
        .from(workers)
        .where(after && gt(workers.id, after))
        .orderBy(workers.id)
        .limit(limit)
        .all()
        .map((row) => read("workers", row)),
    saveWorker(worker) {
      const { id, tokenHash } = worker;
      save("workers", id, worker, (payload) => {
        db()
          .insert(workers)
          .values({ id, tokenHash, payload })
          .onConflictDoUpdate({ target: workers.id, set: { tokenHash, payload } })
          .run();
      });
    },

    job(id) {
      const row = db().select().from(jobs).where(eq(jobs.id, id)).get();
      return row ? readJob(row) : null;
    },
    jobByKey(key) {
      const row = db().select().from(jobs).where(eq(jobs.key, key)).get();
      return row ? readJob(row) : null;
    },
    latestContinuation(reply) {
      const row = db().select().from(jobs).where(eq(jobs.replyId, reply)).orderBy(desc(jobs.id)).limit(1).get();
      return row ? readJob(row) : null;
    },
    jobs: (after, limit) =>
      db()
        .select()
        .from(jobs)
        .where(after && gt(jobs.id, after))
        .orderBy(jobs.id)
        .limit(limit)
        .all()
        .map(readJob),
    jobsWithStatus: (statuses) => db().select().from(jobs).where(inArray(jobs.status, statuses)).all().map(readJob),
    saveJob(record) {
      const { id, status, reply_id: replyId } = record.job;
      const key = record.creation.key ?? null;
      save("jobs", id, { job: record.job, method: record.creation.method }, (payload) => {
        db()
          .insert(jobs)
          .values({ id, status, key, replyId, payload })
          .onConflictDoUpdate({ target: jobs.id, set: { status, key, replyId, payload } })
          .run();
      });
    },
    deleteJob(id) {
      db().delete(jobs).where(eq(jobs.id, id)).run();
      deleteChunks("jobs", id);
    },

    attempt: (id) => find("attempts", db().select().from(attempts).where(eq(attempts.id, id)).get()),
    attemptByLease: (id) => find("attempts", db().select().from(attempts).where(eq(attempts.leaseId, id)).get()),
    attemptsOf: (id) =>
      db()
        .select()
        .from(attempts)
        .where(eq(attempts.job, id))
        .all()
        .map((row) => read("attempts", row)),
    unreleasedAttempts: () =>
      db()
        .select()
        .from(attempts)
        .where(isUnreleased)
        .all()
        .map((row) => read("attempts", row)),
    saveAttempt(attempt) {
      const { id, leaseId, job, worker, lease } = attempt;
      save("attempts", id, attempt, (payload) => {
        db()
          .insert(attempts)
          .values({ id, leaseId, job, worker, lease, payload })
          .onConflictDoUpdate({ target: attempts.id, set: { leaseId, job, worker, lease, payload } })
          .run();
      });
    },

    comment: (id) => find("comments", db().select().from(comments).where(eq(comments.id, id)).get()),
    commentsOf: (id, after, limit) =>
      db()
        .select()
        .from(comments)
        .where(and(eq(comments.job, id), after && gt(comments.id, after)))
        .orderBy(comments.id)
        .limit(limit)
        .all()
        .map((row) => read("comments", row)),
    saveComment(comment) {
      const { id, job_id: job } = comment;
      save("comments", id, comment, (payload) => {
        db().insert(comments).values({ id, job, payload }).onConflictDoUpdate({ target: comments.id, set: { job, payload } }).run();
      });
    },
    question: (id) => find("questions", db().select().from(questions).where(eq(questions.id, id)).get()),
    questions: (after, limit) =>
      db()
        .select()
        .from(questions)
        .where(and(eq(questions.answered, false), after && gt(questions.comment, after)))
        .orderBy(questions.comment)
        .limit(limit)
        .all()
        .map((row) => read("questions", row)),
    saveQuestion(question) {
      const { job: id, comment, isAnswered: answered } = question;
      save("questions", id, question, (payload) => {
        db()
          .insert(questions)
          .values({ id, comment, answered, payload })
          .onConflictDoUpdate({ target: questions.id, set: { comment, answered, payload } })
          .run();
      });
    },

    announcements() {
      const row = db().select().from(announcements).where(eq(announcements.slot, 1)).get();
      return row ? read("announcements", { id: "1", payload: row.payload }) : [];
    },
    saveAnnouncements(times) {
      save("announcements", "1", times, (payload) => {
        db().insert(announcements).values({ slot: 1, payload }).onConflictDoUpdate({ target: announcements.slot, set: { payload } }).run();
      });
    },
  };
}
