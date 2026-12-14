import { ServerFrame, newId } from "@nirvana/protocol";

type Res = { t: "res"; rid: string; ok: boolean; reason?: string; [k: string]: unknown };
type Listener = (f: ServerFrame) => void;

/** A thin admin client: one authenticated socket, request/response by `rid`, plus pushed `event` and `follow_end` frames. */
export class AdminClient {
  private pending = new Map<string, (r: Res) => void>();
  private listeners = new Set<Listener>();
  private closeWaiters: (() => void)[] = [];
  closed: { code: number; reason: string } | null = null;

  private constructor(private ws: WebSocket) {
    ws.addEventListener("message", (m) => {
      if (typeof m.data !== "string") return;
      const p = ServerFrame.safeParse(safeJson(m.data));
      if (!p.success) return;
      if (p.data.t === "res") this.pending.get(p.data.rid)?.(p.data as Res), this.pending.delete(p.data.rid);
      else for (const l of this.listeners) l(p.data);
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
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
      c.listeners.add(function first(f) {
        if (f.t !== "hello_ok") return;
        c.listeners.delete(first);
        resolve(c);
      });
      c.closeWaiters.push(() => reject(new Error(`connection closed during hello (code ${c.closed?.code})`)));
    });
  }

  /** Send a request (a `rid` is added) and wait for its `res`. Rejects if the socket closes first. */
  request(frame: { t: string; [k: string]: unknown }): Promise<Res> {
    const rid = newId();
    return new Promise((resolve, reject) => {
      this.pending.set(rid, resolve);
      this.closeWaiters.push(() => reject(new Error(`connection closed (code ${this.closed?.code})`)));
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

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
