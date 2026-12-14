import type { ServerWebSocket } from "bun";
import { HelloFrame, WorkerFrame, newId, type Json } from "@nirvana/protocol";
import { must } from "../src/must.ts";

type JsonObject = { [key: string]: Json };
type Frame = { t: string } & JsonObject;
export type FakeLease = { lease_id: string; task_id: string; session_id: string | null; expires_at: number; task: JsonObject };

// Worker frames are parsed JSON: read a field as the type the protocol gives it, or a harmless default.
const str = (v: Json | undefined): string => (typeof v === "string" ? v : "");
const obj = (v: Json | undefined): JsonObject => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : {});

/**
 * A scripted control plane for the cases the real one cannot be made to do: withholding or dropping frames while the
 * connection stays up. It speaks the wire protocol and validates every worker frame against the real zod schemas
 * (`invalid` collects the ones that fail). Cursors follow the real rule: only the contiguous prefix is taken.
 */
export class FakeCp {
  readonly url: string;
  /** Every frame received from the worker, in order, tagged with the connection number. */
  readonly frames: (Frame & { conn: number })[] = [];
  readonly invalid: string[] = [];
  /** Events accepted per session. */
  readonly events = new Map<string, { seq: number; type: string; payload: Json }[]>();
  readonly cursors = new Map<string, number>();
  /** The leases `hello_ok` reports. */
  leases: FakeLease[] = [];
  connections = 0;
  readonly sockets = new Set<ServerWebSocket<{ n: number }>>();
  /** Swallow the next N `session_events` batches (no ack), connection stays up. */
  dropBatches = 0;
  /** Do not answer anything (heartbeats included). */
  mute = false;
  /** While true, `session_open` is not answered; `releaseOpens()` answers the held ones. */
  holdOpen = false;
  /** Reply to `session_open` with this failure instead of ok. */
  openFails: string | null = null;
  /** Sessions the server has lost: `session_events` is nacked `no_such_session` until the session is opened again. */
  readonly forget = new Set<string>();
  /** Reply to every `session_events` with this nack instead of storing. */
  nackWith: string | null = null;
  /** Reply to `lease_renew` with this failure. */
  renewFails: string | null = null;
  /** Called for each `task_offer`-claim: return the claim reply fields (default: a fresh lease). */
  claimReply: (taskId: string) => JsonObject = (taskId) => ({
    ok: true,
    lease_id: newId(),
    expires_at: Date.now() + 30_000,
    task: this.taskSpec(taskId),
    replay: false,
  });
  leaseTtlMs = 30_000;
  private held: (() => void)[] = [];
  private server: ReturnType<typeof Bun.serve>;
  readonly workerId = newId();

  constructor(port = 0) {
    this.server = Bun.serve<{ n: number }>({
      port,
      hostname: "127.0.0.1",
      fetch: (req, srv) => (srv.upgrade(req, { data: { n: ++this.connections } }) ? undefined : new Response("ws only", { status: 426 })),
      websocket: {
        open: (ws) => void this.sockets.add(ws),
        close: (ws) => void this.sockets.delete(ws),
        message: (ws, m) => this.onMessage(ws, String(m)),
      },
    });
    this.url = `ws://127.0.0.1:${this.server.port}/ws`;
  }
  get port(): number {
    return this.server.port as number;
  }

  taskSpec(id: string, extra: JsonObject = {}) {
    return { id, title: "t", prompt: "p", repo: "/repo", base_ref: "main", runner: "claude", ...extra };
  }
  private reply(ws: ServerWebSocket<{ n: number }>, frame: object) {
    if (!this.mute) ws.send(JSON.stringify(frame));
  }
  offer(taskId: string, extra: JsonObject = {}) {
    for (const ws of this.sockets)
      ws.send(JSON.stringify({ t: "task_offer", task_id: taskId, title: "t", runner: "claude", required_tags: [], ...extra }));
  }
  broadcast(frame: object) {
    for (const ws of this.sockets) ws.send(JSON.stringify(frame));
  }
  /** Close every worker socket (a network drop). */
  dropConnections() {
    for (const ws of this.sockets) ws.close(1011, "test drop");
  }
  releaseOpens() {
    this.holdOpen = false;
    for (const h of this.held.splice(0)) h();
  }
  of(t: string) {
    return this.frames.filter((f) => f.t === t);
  }
  batches(sessionId?: string) {
    return this.of("session_events").filter((f) => sessionId === undefined || f.session_id === sessionId);
  }
  stop() {
    return this.server.stop(true);
  }

  private onMessage(ws: ServerWebSocket<{ n: number }>, text: string) {
    const raw = JSON.parse(text) as Frame;
    const conn = ws.data.n;
    this.frames.push({ ...raw, conn });
    if (raw.t === "hello") {
      const h = HelloFrame.safeParse(raw);
      if (!h.success) this.invalid.push(`hello: ${h.error.message}`);
      const ids = Array.isArray(raw.sessions) ? raw.sessions.filter((x): x is string => typeof x === "string") : [];
      const cursors: Record<string, number> = {};
      for (const id of ids) if (this.cursors.has(id)) cursors[id] = must(this.cursors.get(id), "the cursor");
      return this.reply(ws, {
        t: "hello_ok",
        role: "worker",
        worker_id: this.workerId,
        lease_ttl_ms: this.leaseTtlMs,
        cursors,
        leases: this.leases,
      });
    }
    const p = WorkerFrame.safeParse(raw);
    if (!p.success) this.invalid.push(`${raw.t}: ${p.error.message}`);
    switch (raw.t) {
      case "heartbeat":
        return this.reply(ws, { t: "hb_ack" });
      case "claim": {
        const taskId = str(raw.task_id);
        const r = this.claimReply(taskId);
        if (r.ok && !this.leases.some((l) => l.lease_id === r.lease_id)) {
          this.leases.push({
            lease_id: str(r.lease_id),
            task_id: taskId,
            session_id: null,
            expires_at: Date.now() + 30_000,
            task: obj(r.task),
          });
        }
        return this.reply(ws, { t: "res", rid: raw.rid, ...r });
      }
      case "lease_renew":
        return this.reply(
          ws,
          this.renewFails
            ? { t: "res", rid: raw.rid, ok: false, reason: this.renewFails }
            : { t: "res", rid: raw.rid, ok: true, expires_at: Date.now() + 30_000 },
        );
      case "session_open": {
        const sessionId = str(raw.session_id);
        const answer = () => {
          if (this.openFails) return this.reply(ws, { t: "res", rid: raw.rid, ok: false, reason: this.openFails });
          this.forget.delete(sessionId);
          if (!this.cursors.has(sessionId)) this.cursors.set(sessionId, 0);
          const l = this.leases.find((x) => x.lease_id === raw.lease_id);
          if (l) l.session_id = sessionId;
          this.reply(ws, { t: "res", rid: raw.rid, ok: true, replay: false });
        };
        return this.holdOpen ? void this.held.push(answer) : answer();
      }
      case "session_events": {
        const sessionId = str(raw.session_id);
        if (this.dropBatches > 0) return void this.dropBatches--;
        if (this.forget.has(sessionId)) return this.reply(ws, { t: "nack", session_id: sessionId, reason: "no_such_session" });
        if (this.nackWith) return this.reply(ws, { t: "nack", session_id: sessionId, reason: this.nackWith });
        let cur = this.cursors.get(sessionId) ?? 0;
        const stored = this.events.get(sessionId) ?? [];
        for (const item of Array.isArray(raw.events) ? raw.events : []) {
          const e = obj(item);
          if (typeof e.seq !== "number" || e.seq !== cur + 1) break; // only the contiguous prefix is taken
          stored.push({ seq: e.seq, type: str(e.type), payload: e.payload ?? null });
          cur = e.seq;
        }
        this.events.set(sessionId, stored);
        this.cursors.set(sessionId, cur);
        return this.reply(ws, { t: "ack", session_id: sessionId, seq: cur });
      }
    }
  }
}
