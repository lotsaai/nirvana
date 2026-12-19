import { ServerFrame, newId, type Json, type ServerMessage } from "@nirvana/protocol";

export type Res = Extract<ServerMessage, { t: "res" }>;
/** A request frame: a type tag plus JSON fields (the client adds `rid`). */
export type AdminRequest = { t: string; [k: string]: Json | undefined };
type Listener = (f: ServerMessage) => void;

/** A thin admin client: one authenticated socket, request/response by `rid`, plus pushed `event` and `follow_end` frames. */
export class AdminClient {
  private pending = new Map<string, { resolve: (r: Res) => void; reject: (e: Error) => void }>();
  private listeners = new Set<Listener>();
  private closeWaiters: (() => void)[] = [];
  closed: { code: number; reason: string } | null = null;

  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (m) => {
      if (typeof m.data !== "string") return;
      const p = ServerFrame.safeParse(safeJson(m.data));
      if (!p.success) return;
      if (p.data.t === "res") {
        this.pending.get(p.data.rid)?.resolve(p.data);
        this.pending.delete(p.data.rid);
      } else for (const l of this.listeners) l(p.data);
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      // Every outstanding request fails now; nothing is left waiting on a dead socket.
      for (const p of this.pending.values()) p.reject(new Error(`connection closed (code ${e.code})`));
      this.pending.clear();
      for (const w of this.closeWaiters) w();
    });
  }

  /** Connect and authenticate. Rejects with the close code if the server refuses the token. */
  static connect(url: string, token: string): Promise<AdminClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const c = new AdminClient(ws);
      ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)));
      ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "hello", role: "admin", token })));
      const onClose = () => reject(new Error(`connection closed during hello (code ${c.closed?.code})`));
      c.closeWaiters.push(onClose);
      c.listeners.add(function first(f) {
        if (f.t !== "hello_ok") return;
        c.listeners.delete(first);
        c.closeWaiters.splice(c.closeWaiters.indexOf(onClose), 1);
        resolve(c);
      });
    });
  }

  /** Send a request (a `rid` is added) and wait for its `res`. Rejects if the socket closes first. */
  request(frame: AdminRequest): Promise<Res> {
    const rid = newId();
    return new Promise((resolve, reject) => {
      if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
        return reject(new Error(`connection is closed${this.closed ? ` (code ${this.closed.code})` : ""}`));
      }
      this.pending.set(rid, { resolve, reject });
      this.ws.send(JSON.stringify({ ...frame, rid }));
    });
  }

  onFrame(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  close(): void {
    this.ws.close();
  }

  whenClosed(): Promise<void> {
    return this.closed ? Promise.resolve() : new Promise((r) => this.closeWaiters.push(r));
  }
}

/**
 * A transcript in pages. The first request may name a task; it resolves to the task's latest session, and every later
 * page (and any follow) uses that session's id, so a new attempt starting between pages cannot mix sessions.
 * Yields each `res`; stops when a page is short or refused.
 */
export async function* transcriptPages(
  c: AdminClient,
  target: { task_id?: Json | undefined; session_id?: Json | undefined },
  afterId?: string,
  limit = 1000,
): AsyncGenerator<Res> {
  let page = await c.request({ t: "transcript.read", ...target, ...(afterId === undefined ? {} : { after_id: afterId }), limit });
  yield page;
  while (page.ok && Array.isArray(page.events) && page.events.length === limit) {
    const last = page.events.at(-1);
    const id = last !== null && typeof last === "object" && !Array.isArray(last) ? last.id : undefined;
    if (typeof id !== "string") throw new Error("transcript page ends with an event without an id");
    page = await c.request({ t: "transcript.read", session_id: page.session_id, after_id: id, limit });
    yield page;
  }
}

function safeJson(s: string): Json {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
