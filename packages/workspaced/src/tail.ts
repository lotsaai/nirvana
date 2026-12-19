import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { isUuidV7, type Json } from "@nirvana/protocol";
import { IMMEDIATE, type WorkerDb } from "./db.ts";
import { EnqueueError, type Outbox } from "./outbox.ts";
import { FINAL_STATES, sessions } from "./schema.ts";
import type { SessionStore } from "./store.ts";

export const EVENTS_FILE = "events.jsonl";

/**
 * One line of `events.jsonl`: a JSON object `{id, ts?, type, payload?}`. `id` is the UUID v7 the agent adapter gave the
 * event; `ts` is ISO-8601 (the time of the tail is used if it is missing or malformed); `type` is 1-64 characters. A
 * line that is not that becomes an `invalid_line` event with an id the worker makes (the error and the byte count,
 * never the content), so one bad line cannot wedge a session.
 */
export type TailOptions = {
  chunkBytes?: number;
  /** A line longer than this is skipped (one `invalid_line` event for it). */
  maxLineBytes?: number;
  /** Lines enqueued per transaction. */
  linesPerTx?: number;
  /** `watch` reads at most about this many bytes per pass, then yields to the event loop before the next. */
  pollBytes?: number;
  log?: (msg: string) => void;
};

const decoder = new TextDecoder();

type Parsed = { id: string; type: string; payload: Json | undefined; ts?: string } | { invalid: string; bytes: number };

function parseLine(bytes: Uint8Array): Parsed {
  let end = bytes.length;
  if (end > 0 && bytes[end - 1] === 13) end--; // CRLF
  const text = decoder.decode(bytes.subarray(0, end));
  let v: Json;
  try {
    v = JSON.parse(text);
  } catch {
    return { invalid: "not valid JSON", bytes: bytes.length };
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { invalid: "not a JSON object", bytes: bytes.length };
  if (typeof v.id !== "string" || !isUuidV7(v.id)) return { invalid: "id must be a UUID v7", bytes: bytes.length };
  if (typeof v.type !== "string" || v.type.length < 1 || v.type.length > 64)
    return { invalid: "type must be 1-64 characters", bytes: bytes.length };
  const ts = typeof v.ts === "string" && v.ts.length <= 64 && !Number.isNaN(Date.parse(v.ts)) ? v.ts : undefined;
  return { id: v.id, type: v.type, payload: v.payload, ...(ts === undefined ? {} : { ts }) };
}

/**
 * Reads each session's `events.jsonl` from `log_offset` and enqueues every complete line through the outbox boundary,
 * advancing `log_offset` in the same transaction. A partial trailing line waits for its newline. It never enqueues
 * for a session that is final or has its result queued.
 */
export function createTail(deps: { db: WorkerDb; outbox: Outbox; store: SessionStore } & TailOptions) {
  const { db, outbox, store } = deps;
  const chunk = deps.chunkBytes ?? 1024 * 1024;
  const maxLine = deps.maxLineBytes ?? 8 * 1024 * 1024;
  const perTx = deps.linesPerTx ?? 500;
  const pollBytes = deps.pollBytes ?? 1024 * 1024;
  const log = deps.log ?? ((m: string) => console.error(m));
  /**
   * Sessions in the middle of an over-long line: the absolute offset scanned so far for its newline. Only a hint: the
   * persisted `log_offset` stays at the start of the line until the newline is found, so a restart simply scans again.
   */
  const skipScan = new Map<string, number>();

  /** Read up to `len` bytes at `off`; returns the bytes and the file size. */
  function read(path: string, off: number, len: number): { bytes: Uint8Array; size: number } {
    let fd: number;
    try {
      fd = openSync(path, "r");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { bytes: new Uint8Array(0), size: 0 };
      throw e;
    }
    try {
      const size = fstatSync(fd).size;
      const n = Math.max(0, Math.min(len, size - off));
      const buf = new Uint8Array(n);
      let got = 0;
      while (got < n) {
        const r = readSync(fd, buf, got, n - got, off + got);
        if (r === 0) break;
        got += r;
      }
      return { bytes: buf.subarray(0, got), size };
    } finally {
      closeSync(fd);
    }
  }

  /** Enqueue every complete line currently in the log. Returns the number of events enqueued. */
  function drain(sessionId: string, budget = Infinity): number {
    return pass(sessionId, budget).count;
  }

  /** `more` is true when the byte budget ran out before the end of the log. */
  function pass(sessionId: string, budget: number): { count: number; more: boolean } {
    let total = 0;
    let spent = 0;
    for (;;) {
      if (spent >= budget) return { count: total, more: true };
      const s = store.get(sessionId);
      if (!s || FINAL_STATES.includes(s.state) || s.resultQueued) return { count: total, more: false };
      const path = join(s.dir, EVENTS_FILE);
      const scanFrom = skipScan.get(sessionId);
      if (scanFrom !== undefined) {
        // Look for the end of the over-long line; one invalid_line and the offset past it commit together.
        let pos = scanFrom;
        for (;;) {
          const r = read(path, pos, chunk);
          if (r.bytes.length === 0) {
            skipScan.set(sessionId, pos);
            return { count: total, more: false };
          }
          const nl = r.bytes.indexOf(10);
          if (nl >= 0) {
            const end = pos + nl + 1;
            db.transaction((tx) => {
              outbox.enqueueIn(tx, sessionId, "invalid_line", { error: "line too long", bytes: end - s.logOffset });
              tx.update(sessions).set({ logOffset: end }).where(eq(sessions.id, sessionId)).run();
            }, IMMEDIATE);
            skipScan.delete(sessionId);
            outbox.notify(sessionId);
            total++;
            spent += nl + 1;
            break;
          }
          pos += r.bytes.length;
          spent += r.bytes.length;
          if (spent >= budget) {
            skipScan.set(sessionId, pos); // resume here on the next turn
            return { count: total, more: true };
          }
        }
        continue;
      }
      let want = chunk;
      let got = read(path, s.logOffset, want);
      if (got.bytes.length === 0) return { count: total, more: false };
      // Grow the window until it holds a newline, the end of the file, or the line limit.
      while (got.bytes.indexOf(10) < 0 && got.bytes.length === want && want < maxLine && s.logOffset + want < got.size) {
        want = Math.min(want * 2, maxLine);
        got = read(path, s.logOffset, want);
      }
      const bytes = got.bytes;
      // Cut the window into complete lines.
      const lines: Uint8Array[] = [];
      let pos = 0;
      while (lines.length < perTx) {
        const nl = bytes.indexOf(10, pos);
        if (nl < 0) break;
        lines.push(bytes.subarray(pos, nl));
        pos = nl + 1;
      }
      if (lines.length === 0) {
        if (bytes.length < maxLine) return { count: total, more: false }; // a partial trailing line waits
        skipScan.set(sessionId, s.logOffset + bytes.length); // over-long: find its end without moving log_offset
        spent += bytes.length; // the window was read: it counts against the budget
        continue;
      }
      const consumed = pos;
      const count = db.transaction((tx) => {
        let n = 0;
        const invalid = (why: string, size: number) => {
          outbox.enqueueIn(tx, sessionId, "invalid_line", { error: why, bytes: size });
          n++;
        };
        for (const line of lines) {
          if (line.length === 0) continue;
          const p = parseLine(line);
          if ("invalid" in p) {
            invalid(p.invalid, p.bytes);
            continue;
          }
          try {
            outbox.enqueueIn(tx, sessionId, p.type, p.payload, p.ts === undefined ? { id: p.id } : { id: p.id, ts: p.ts });
            n++;
          } catch (e) {
            if (!(e instanceof EnqueueError) || e.code !== "bad_event") throw e;
            invalid(e.message.slice(0, 200), line.length);
          }
        }
        tx.update(sessions)
          .set({ logOffset: s.logOffset + consumed })
          .where(eq(sessions.id, sessionId))
          .run();
        return n;
      }, IMMEDIATE);
      if (count > 0) outbox.notify(sessionId);
      total += count;
      spent += consumed;
    }
  }

  /**
   * `drain` in passes of at most `pollBytes`, yielding to the event loop between them (heartbeats, acks and renewals
   * of other sessions keep running while a large backlog is read). Every complete line is committed when it resolves.
   */
  async function drainAll(sessionId: string): Promise<number> {
    let total = 0;
    for (;;) {
      const r = pass(sessionId, pollBytes);
      total += r.count;
      if (!r.more) return total;
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  return {
    drain,
    drainAll,
    pass,
    /** Poll `drain` every `intervalMs` until the returned stop function is called. */
    watch(sessionId: string, intervalMs = 50): () => void {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout>;
      const run = () => {
        let more = false;
        try {
          more = pass(sessionId, pollBytes).more;
        } catch (e) {
          log(`tail ${sessionId}: ${(e as Error).message}`);
        }
        if (stopped) return;
        // A backlog continues on the next turn of the event loop (heartbeats, acks and renewals run in between).
        timer = more ? setTimeout(run, 0) : setTimeout(run, intervalMs);
      };
      timer = setTimeout(run, intervalMs);
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
  };
}
export type Tail = ReturnType<typeof createTail>;
