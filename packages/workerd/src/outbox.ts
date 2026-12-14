import { and, asc, eq, gt, lte, notInArray, sql } from "drizzle-orm";
import { MAX_EVENT_BYTES, MAX_STRING_BYTES, ResultPayload, newId, type Json } from "@nirvana/protocol";
import { IMMEDIATE, type WorkerDb, type WorkerTx } from "./db.ts";
import { must } from "./must.ts";
import { outbox, sessions } from "./schema.ts";
import { FINAL_STATES } from "./schema.ts";
import type { Redactor } from "./redact.ts";
import type { Clock, SessionRow } from "./store.ts";

/**
 * `bad_event`: this event cannot be queued (bad type, not JSON-encodable, an unusable result). `closed`: the session
 * is final or already has its result queued, so nothing more may enter its outbox.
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

export type OutboxEvent = { seq: number; ts: string; type: string; payload: Json };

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
    // seq reserves its widest encoding: the envelope is measured as the control plane measures it, with the real seq
    const size = encodedBytes({ seq: Number.MAX_SAFE_INTEGER, ts, type, payload: cut });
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
   * Redact -> bound -> assign seq -> insert, inside the caller's transaction (so the tail can advance `log_offset`
   * in the same one). The only way a row enters the outbox. `opts.terminal` also records `terminal_seq` and the
   * state `settled`. Returns the seq. Throws `EnqueueError`; nothing is written when it throws.
   */
  function enqueueIn(
    tx: WorkerTx,
    sessionId: string,
    type: string,
    payload: Json | undefined,
    opts: { ts?: string; terminal?: boolean } = {},
  ): number {
    const s = tx.select().from(sessions).where(eq(sessions.id, sessionId)).get();
    if (!s) throw new EnqueueError("no_such_session", `no session ${sessionId}`);
    if (FINAL_STATES.includes(s.state)) throw new EnqueueError("closed", `session is ${s.state}`);
    if (s.terminalSeq !== null) throw new EnqueueError("closed", "the session's result is already queued");
    // `ts` is never stored as given (it would bypass redaction, and Date.parse accepts trailing text): only the canonical form.
    // `result` is the terminal item and goes through `enqueueResult` only, which records terminal_seq with it.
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
    const seq = s.lastSeq + 1;
    tx.insert(outbox).values({ id: newId(), sessionId, seq, type: safeType, ts, payload: safe }).run();
    tx.update(sessions)
      .set({ lastSeq: seq, updatedAt: now(), ...(opts.terminal ? { terminalSeq: seq, state: "settled" as const } : {}) })
      .where(eq(sessions.id, sessionId))
      .run();
    return seq;
  }

  return {
    enqueueIn,
    /** `enqueueIn` in its own transaction. */
    enqueue(sessionId: string, type: string, payload: Json | undefined, opts: { ts?: string } = {}): number {
      const seq = db.transaction((tx) => enqueueIn(tx, sessionId, type, payload, opts), IMMEDIATE);
      notify(sessionId);
      return seq;
    },
    /**
     * Queue the session's terminal `result` item: enqueue, `terminal_seq` and the state `settled` in one transaction
     * (`inTx` runs in it too, for the settle path's own writes). After it nothing more can be enqueued.
     */
    enqueueResult(sessionId: string, payload: Json | undefined, inTx?: (tx: WorkerTx) => void): number {
      const seq = db.transaction((tx) => {
        const n = enqueueIn(tx, sessionId, "result", payload, { terminal: true });
        inTx?.(tx);
        return n;
      }, IMMEDIATE);
      notify(sessionId);
      return seq;
    },
    /**
     * Record that the control plane holds events up to `seq` (an `ack` or a hello cursor): delete the outbox rows
     * `<= seq` and set `acked_seq` in one transaction; when that covers the queued result the session is `closed`.
     */
    ack(sessionId: string, seq: number): SessionRow | null {
      return db.transaction((tx) => {
        const s = tx.select().from(sessions).where(eq(sessions.id, sessionId)).get();
        if (!s) return null;
        if (seq <= s.ackedSeq) return s;
        tx.delete(outbox)
          .where(and(eq(outbox.sessionId, sessionId), lte(outbox.seq, seq)))
          .run();
        const done = s.terminalSeq !== null && seq >= s.terminalSeq && !FINAL_STATES.includes(s.state);
        return must(
          tx
            .update(sessions)
            .set({ ackedSeq: seq, updatedAt: now(), ...(done ? { state: "closed" as const } : {}) })
            .where(eq(sessions.id, sessionId))
            .returning()
            .get(),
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
    /** The next events past `afterSeq`, in order (read by the transport). */
    page(sessionId: string, afterSeq: number, limit: number): OutboxEvent[] {
      return db
        .select({ seq: outbox.seq, ts: outbox.ts, type: outbox.type, payload: outbox.payload })
        .from(outbox)
        .where(and(eq(outbox.sessionId, sessionId), gt(outbox.seq, afterSeq)))
        .orderBy(asc(outbox.seq))
        .limit(limit)
        .all();
    },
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
