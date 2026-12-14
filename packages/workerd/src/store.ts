import { eq, ne, and, notInArray, asc, isNull } from "drizzle-orm";
import { newId, type Json } from "@nirvana/protocol";
import { IMMEDIATE, type WorkerDb, type WorkerTx } from "./db.ts";
import { FINAL_STATES, sessions, type SessionState } from "./schema.ts";
import type { Runner } from "./config.ts";

export type SessionRow = typeof sessions.$inferSelect;
export type Clock = () => number;

export type JournalInput = {
  leaseId: string;
  taskId: string;
  task: object;
  runner: Runner;
  /** The control plane's session id when it already has one for the lease (adoption); otherwise a new UUID v7. */
  sessionId?: string | null;
  /** The session directory for the id that ends up in the row. */
  dirFor: (sessionId: string) => string;
  /** The control plane already has this session (adoption of a lease that has one). */
  opened?: boolean;
};

/** The daemon's view of its sessions. Small on purpose: the supervisor (PR4b) adds its own transitions through `update`. */
export function createSessionStore(db: WorkerDb, now: Clock = Date.now) {
  const get = (id: string): SessionRow | null => db.select().from(sessions).where(eq(sessions.id, id)).get() ?? null;
  const byLease = (leaseId: string): SessionRow | null => db.select().from(sessions).where(eq(sessions.leaseId, leaseId)).get() ?? null;
  return {
    get,
    byLease,
    /** Any local row for the task (retained workspace): such a task is declined, never claimed. */
    forTask: (taskId: string): SessionRow[] => db.select().from(sessions).where(eq(sessions.taskId, taskId)).all(),
    all: (): SessionRow[] => db.select().from(sessions).orderBy(asc(sessions.createdAt), asc(sessions.id)).all(),
    /** Sessions that are not `closed` or `interrupted`. */
    live: (): SessionRow[] =>
      db
        .select()
        .from(sessions)
        .where(notInArray(sessions.state, [...FINAL_STATES]))
        .orderBy(asc(sessions.createdAt), asc(sessions.id))
        .all(),
    /**
     * Journal a claim reply (or an adopted lease) as `claimed`. UNIQUE(lease_id) makes it idempotent: a duplicate
     * reply, or an adoption of a lease that was journaled in the meantime, returns the existing row (`created: false`).
     */
    journalClaim(a: JournalInput): { row: SessionRow; created: boolean } {
      return db.transaction((tx) => {
        const ex = tx.select().from(sessions).where(eq(sessions.leaseId, a.leaseId)).get();
        if (ex) return { row: ex, created: false };
        const id = a.sessionId ?? newId();
        const t = now();
        const row = tx
          .insert(sessions)
          .values({
            id,
            taskId: a.taskId,
            leaseId: a.leaseId,
            runner: a.runner,
            task: a.task,
            dir: a.dirFor(id),
            opened: a.opened ?? false,
            createdAt: t,
            updatedAt: t,
          })
          .returning()
          .get();
        return { row, created: true };
      }, IMMEDIATE);
    },
    /**
     * The session's process group is known to be quiescent: forget it, so nothing ever signals the number again
     * (and `cleanup` no longer sees a group). Works in any state, a final one included, inside `tx` if given.
     * `identity` records the child's pid and start time when the row never had them (a group found through the
     * published `child.pid`): a row with a pid and no pgid means "ended", a row with neither means "never recorded".
     */
    clearGroup(id: string, tx?: WorkerTx, identity?: { pid: number; pidStart: number }): void {
      (tx ?? db)
        .update(sessions)
        .set({ pgid: null, updatedAt: now(), ...(identity ? { pid: identity.pid, pidStart: identity.pidStart } : {}) })
        .where(eq(sessions.id, id))
        .run();
    },
    /**
     * Record the workspace a `prepare` made, when the row went final while it was being made (so `update` refused it):
     * `cleanup` can then find the on-disk workspace. Works in any state, a final one included; sets only `workspace`,
     * and only when the row has none yet. Never changes the state.
     */
    recordWorkspace(id: string, workspace: { [key: string]: Json }): void {
      db.update(sessions)
        .set({ workspace, updatedAt: now() })
        .where(and(eq(sessions.id, id), isNull(sessions.workspace)))
        .run();
    },
    /** Change columns of a non-final session (never resurrects a `closed`/`interrupted` one). */
    update(id: string, patch: Partial<Omit<typeof sessions.$inferInsert, "id" | "leaseId" | "createdAt">>): SessionRow | null {
      return (
        db
          .update(sessions)
          .set({ ...patch, updatedAt: now() })
          .where(and(eq(sessions.id, id), ne(sessions.state, "closed"), ne(sessions.state, "interrupted")))
          .returning()
          .get() ?? null
      );
    },
  };
}
export type SessionStore = ReturnType<typeof createSessionStore>;
export const isFinal = (s: SessionState) => FINAL_STATES.includes(s);
