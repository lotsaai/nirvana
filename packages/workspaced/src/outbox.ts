import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import { MAX_EVENT_BYTES, MAX_STRING_BYTES, ResultPayload, isUuidV7, newId, type Json } from "@nirvana/protocol";
import { IMMEDIATE, type WorkerDb, type WorkerTx } from "./db.ts";
import { must } from "./must.ts";
import { outbox, sessions } from "./schema.ts";
import { FINAL_STATES } from "./schema.ts";
import type { Redactor } from "./redact.ts";
import type { Clock, SessionRow } from "./store.ts";

/**
 * `bad_event`: this event cannot be queued (bad type or id, not JSON-encodable, an unusable result). `closed`: the
 * session is final or already has its result queued, so nothing more may enter its outbox.
 */
export class EnqueueError extends Error {
  constructor(
    readonly code: "bad_event" | "closed" | "no_such_session",
    message: string,
  ) {
    super(message);
    this.name = "EnqueueError";
  }
}

export type OutboxEvent = { id: string; ts: string; type: string; payload: Json };

const encoder = new TextEncoder();
const bytesOf = (s: string) => Buffer.byteLength(s);

/** The longest prefix of `s` whose UTF-8 encoding is at most `max` bytes (never splits a code point). */
function cutString(s: string, max: number): string {
  if (s.length * 3 <= max || bytesOf(s) <= max) return s;
  const { read } = encoder.encodeInto(s, new Uint8Array(max));
  return s.slice(0, read);
}

class KeyTooLong extends Error {}

/** Cut every string leaf at `max` bytes (a key that long cannot be cut without merging fields: `KeyTooLong`). */
function cutLeaves(value: Json, max: number): Json {
  if (typeof value === "string") return cutString(value, max);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => cutLeaves(v, max));
  const out: { [key: string]: Json } = {};
  for (const [k, v] of Object.entries(value)) {
    if (k.length * 3 > max && bytesOf(k) > max) throw new KeyTooLong();
    // defineProperty, not assignment: an own `__proto__` key must stay a plain field
    Object.defineProperty(out, k, { value: cutLeaves(v, max), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const encodedBytes = (v: Json): number => {
  const s = JSON.stringify(v);
  if (s === undefined) throw new EnqueueError("bad_event", "payload is not JSON-encodable");
  return bytesOf(s);
};

/**
 * Bound an already redacted payload: each string leaf is cut at 128 KiB; if the encoded event (with its envelope)
 * still exceeds 256 KiB, the payload is replaced by `{truncated:true, bytes:N}` (N = the encoded payload size). A
 * result keeps its `status` so the control plane still accepts it as the terminal item.
 */
export function boundPayload(type: string, ts: string, payload: Json, opts: { maxString?: number; maxEvent?: number } = {}): Json {
  const maxString = opts.maxString ?? MAX_STRING_BYTES;
  const maxEvent = opts.maxEvent ?? MAX_EVENT_BYTES;
  let cut: Json | undefined;
  let originalBytes: number | null = null;
  try {
    cut = cutLeaves(payload, maxString);
  } catch (e) {
    if (!(e instanceof KeyTooLong)) throw e;
    originalBytes = encodedBytes(payload);
    cut = undefined;
  }
  if (cut !== undefined) {
    // the envelope is measured as the control plane measures it, with a real (fixed-width) event id
    const size = encodedBytes({ id: newId(), ts, type, payload: cut });
    if (size <= maxEvent) return cut;
    originalBytes = encodedBytes(cut);
  }
  const status = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? payload.status : undefined;
  return { ...(type === "result" && typeof status === "string" ? { status } : {}), truncated: true, bytes: originalBytes };
}

export type OutboxOptions = { redact: Redactor; now?: Clock };

export function createOutbox(db: WorkerDb, o: OutboxOptions) {
  const now = o.now ?? Date.now;
  const listeners = new Set<(sessionId: string) => void>();
  const notify = (sessionId: string) => listeners.forEach((l) => l(sessionId));

  /**
   * Redact -> bound -> insert with the event's id, inside the caller's transaction (so the tail can advance
   * `log_offset` in the same one). The only way a row enters the outbox. `opts.id` is the id the line carries (a UUID
   * v7, else `bad_event`); without it the worker makes one (an item it creates itself). `opts.terminal` also records
   * `result_queued` and the state `settled`. Returns the id. Throws `EnqueueError`; nothing is written when it throws.
   */
  function enqueueIn(
    tx: WorkerTx,
    sessionId: string,
    type: string,
    payload: Json | undefined,
    opts: { id?: string; ts?: string; terminal?: boolean } = {},
  ): string {
    const s = tx.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!s) throw new EnqueueError("no_such_session", `no session ${sessionId}`);
    if (FINAL_STATES.includes(s.state)) throw new EnqueueError("closed", `session is ${s.state}`);
    if (s.resultQueued) throw new EnqueueError("closed", "the session's result is already queued");
    if (opts.id !== undefined && !isUuidV7(opts.id)) throw new EnqueueError("bad_event", "id must be a UUID v7");
    // `ts` is never stored as given (it would bypass redaction, and Date.parse accepts trailing text): only the canonical form.
    // `result` is the terminal item and goes through `enqueueResult` only, which records result_queued with it.
    if (type === "result" && !opts.terminal) throw new EnqueueError("bad_event", "type result is reserved for the terminal item");
    const ms = opts.ts === undefined ? now() : Date.parse(opts.ts);
    if (!Number.isFinite(ms)) throw new EnqueueError("bad_event", "ts is not a date");
    const ts = new Date(ms).toISOString();
    let safeType: string;
    let safe: Json;
    try {
      safeType = o.redact(type);
      if (typeof safeType !== "string" || safeType.length < 1 || safeType.length > 64)
        throw new EnqueueError("bad_event", "type must be 1-64 characters");
      safe = o.redact(payload === undefined || payload === null ? {} : payload);
      if (opts.terminal && !ResultPayload.safeParse(safe).success) {
        throw new EnqueueError("bad_event", "a result needs status completed, failed or aborted");
      }
      // The control plane rejects a payload that arrives as JSON null (Infinity, NaN, a function, a toJSON returning null).
      const wire = JSON.stringify(safe);
      if (wire === undefined || wire === "null") throw new EnqueueError("bad_event", "payload is not JSON-encodable");
      safe = boundPayload(safeType, ts, safe);
    } catch (e) {
      if (e instanceof EnqueueError) throw e;
      throw new EnqueueError("bad_event", (e as Error).message); // e.g. a payload nested too deeply to walk
    }
    const id = opts.id ?? newId();
    // shortcut: only an id still in the outbox is caught; one already acked and deleted is caught by nirvanad (skipped)
    if (tx.select({ id: outbox.id }).from(outbox).where(eq(outbox.id, id)).get())
      throw new EnqueueError("bad_event", "id is already in the outbox");
    tx.insert(outbox).values({ id, sessionId, type: safeType, ts, payload: safe }).run();
    tx.update(sessions)
      .set({ updatedAt: now(), ...(opts.terminal ? { resultQueued: true, state: "settled" as const } : {}) })
      .where(eq(sessions.id, sessionId))
      .run();
    return id;
  }

  return {
    enqueueIn,
    /** `enqueueIn` in its own transaction. */
    enqueue(sessionId: string, type: string, payload: Json | undefined, opts: { id?: string; ts?: string } = {}): string {
      const id = db.transaction((tx) => enqueueIn(tx, sessionId, type, payload, opts), IMMEDIATE);
      notify(sessionId);
      return id;
    },
    /**
     * Queue the session's terminal `result` item with a new id: enqueue, `result_queued` and the state `settled` in one
     * transaction (`inTx` runs in it too, for the settle path's own writes). After it nothing more can be enqueued.
     */
    enqueueResult(sessionId: string, payload: Json | undefined, inTx?: (tx: WorkerTx) => void): string {
      const id = db.transaction((tx) => {
        const n = enqueueIn(tx, sessionId, "result", payload, { terminal: true });
        inTx?.(tx);
        return n;
      }, IMMEDIATE);
      notify(sessionId);
      return id;
    },
    /**
     * The control plane holds these events (an `ack` or `hello_ok.stored`): delete exactly the outbox rows with these
     * ids in one transaction; when the queued result is among them the session is `closed`.
     */
    ack(sessionId: string, ids: string[]): SessionRow | null {
      return db.transaction((tx) => {
        const s = tx.select().from(sessions).where(eq(sessions.id, sessionId)).get();
        if (!s) return null;
        if (!ids.length) return s;
        const result = tx
          .select({ id: outbox.id })
          .from(outbox)
          .where(and(eq(outbox.sessionId, sessionId), eq(outbox.type, "result"), inArray(outbox.id, ids)))
          .get();
        tx.delete(outbox)
          .where(and(eq(outbox.sessionId, sessionId), inArray(outbox.id, ids)))
          .run();
        if (!result || FINAL_STATES.includes(s.state)) return s;
        return must(
          tx.update(sessions).set({ state: "closed", updatedAt: now() }).where(eq(sessions.id, sessionId)).returning().get(),
          "the acked session",
        );
      }, IMMEDIATE);
    },
    /** Mark the session `interrupted` and drop its outbox in one transaction. Returns the row as it was, or null if it was already final. */
    interrupt(sessionId: string): SessionRow | null {
      return db.transaction((tx) => {
        const s = tx
          .select()
          .from(sessions)
          .where(and(eq(sessions.id, sessionId), notInArray(sessions.state, [...FINAL_STATES])))
          .get();
        if (!s) return null;
        tx.delete(outbox).where(eq(outbox.sessionId, sessionId)).run();
        tx.update(sessions).set({ state: "interrupted", updatedAt: now() }).where(eq(sessions.id, sessionId)).run();
        return s;
      }, IMMEDIATE);
    },
    /** The first `limit` unacknowledged events, in emit (insertion) order (read by the transport). */
    page(sessionId: string, limit: number): OutboxEvent[] {
      return db
        .select({ id: outbox.id, ts: outbox.ts, type: outbox.type, payload: outbox.payload })
        .from(outbox)
        .where(eq(outbox.sessionId, sessionId))
        .orderBy(sql`rowid`)
        .limit(limit)
        .all();
    },
    /** Every unacknowledged event id of the session, in emit order (for `hello`). */
    unacked: (sessionId: string): string[] =>
      db
        .select({ id: outbox.id })
        .from(outbox)
        .where(eq(outbox.sessionId, sessionId))
        .orderBy(sql`rowid`)
        .all()
        .map((r) => r.id),
    /** Sessions with unacknowledged rows (a closed session can still have some, after a lost ack). */
    pending: (): string[] =>
      db
        .selectDistinct({ id: outbox.sessionId })
        .from(outbox)
        .all()
        .map((r) => r.id),
    count: (sessionId: string): number =>
      must(
        db
          .select({ n: sql<number>`count(*)` })
          .from(outbox)
          .where(eq(outbox.sessionId, sessionId))
          .get(),
        "the count row",
      ).n,
    /** Called after each committed enqueue, so the transport can pump without polling. */
    onEnqueue(fn: (sessionId: string) => void): () => void {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
    notify,
  };
}
export type Outbox = ReturnType<typeof createOutbox>;
