import { must } from "../helpers.ts";
import { newId, type Json } from "@nirvana/protocol";

/** A frame as the server sent it: JSON.parse output, read field by field by the tests. */
export type Frame = { t: string; [k: string]: Json | undefined };
export type Res = Frame & { t: "res"; ok: boolean };

export type FakeWorkerOptions = {
  token: string;
  tags?: string[];
  runners?: ("claude" | "pi")[];
  slots?: number;
  /** Session ids this worker still has locally; the server answers with its cursors for the ones this worker owns. */
  sessions?: string[];
  /** Runs for every `task_offer` frame (after it is buffered). Use `claimOffers`/`declineOffers`, or your own. */
  onOffer?: (offer: Frame, w: FakeWorker) => void;
  /** Default wait ceiling (not a pause: waits return as soon as the frame is there). */
  timeoutMs?: number;
};

/**
 * A scripted worker speaking the real wire protocol over a real WebSocket. It buffers every frame it receives;
 * tests wait on observed frames (`next`) instead of sleeping. Reusable by the daemon's tests.
 */
export class FakeWorker {
  helloOk!: Frame;
  /** Frames received after hello_ok that no `next()` has consumed yet. */
  readonly inbox: Frame[] = [];
  closed: { code: number; reason: string } | null = null;
  private waiters: { pred: (f: Frame) => boolean; resolve: (f: Frame) => void }[] = [];
  private closeWaiters: (() => void)[] = [];
  private constructor(
    readonly ws: WebSocket,
    private o: FakeWorkerOptions,
  ) {}

  static async connect(url: string, o: FakeWorkerOptions): Promise<FakeWorker> {
    const w = await FakeWorker.open(url, o);
    w.helloOk = await w.next((f) => f.t === "hello_ok");
    return w;
  }

  /** Connect and send `hello` but do not wait for `hello_ok` (auth failure tests). */
  static open(url: string, o: FakeWorkerOptions, hello: object | null = null): Promise<FakeWorker> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const w = new FakeWorker(ws, o);
      ws.addEventListener("error", () => reject(new Error(`cannot connect to ${url}`)));
      ws.addEventListener("close", (e) => {
        w.closed = { code: e.code, reason: e.reason };
        for (const c of w.closeWaiters) c();
      });
      ws.addEventListener("message", (m) => w.receive(String(m.data)));
      ws.addEventListener("open", () => {
        if (hello !== null) ws.send(JSON.stringify(hello));
        else {
          ws.send(
            JSON.stringify({
              t: "hello",
              role: "worker",
              token: o.token,
              tags: o.tags ?? [],
              runners: o.runners ?? ["claude"],
              capacity: { slots: o.slots ?? 1 },
              version: "fake",
              sessions: o.sessions ?? [],
            }),
          );
        }
        resolve(w);
      });
    });
  }

  private receive(text: string): void {
    const f: Frame = JSON.parse(text);
    const i = this.waiters.findIndex((w) => w.pred(f));
    if (i >= 0) must(this.waiters.splice(i, 1)[0], "this.waiters.splice(i, 1)[0]").resolve(f);
    else this.inbox.push(f);
    if (f.t === "task_offer") this.o.onOffer?.(f, this);
  }

  /** Consume and return the first frame matching `pred`, waiting for it if necessary. */
  next(pred: (f: Frame) => boolean, what = "frame"): Promise<Frame> {
    const i = this.inbox.findIndex(pred);
    if (i >= 0) return Promise.resolve(must(this.inbox.splice(i, 1)[0], "this.inbox.splice(i, 1)[0]"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`timed out waiting for ${what}; inbox: ${JSON.stringify(this.inbox).slice(0, 500)}`)),
        this.o.timeoutMs ?? 10_000,
      );
      this.waiters.push({
        pred,
        resolve: (f) => {
          clearTimeout(timer);
          resolve(f);
        },
      });
    });
  }
  nextOfType = (t: string) => this.next((f) => f.t === t, t);
  offer = () => this.nextOfType("task_offer");

  send(frame: object): void {
    this.ws.send(JSON.stringify(frame));
  }
  sendRaw(text: string): void {
    this.ws.send(text);
  }

  /** Send a request and wait for its `res`. */
  async request(frame: Frame): Promise<Res> {
    const rid = newId();
    const p = this.next((f) => f.t === "res" && f.rid === rid, `res ${frame.t}`);
    this.send({ ...frame, rid });
    return (await p) as Res;
  }
  claim = (task_id: string) => this.request({ t: "claim", task_id });
  renew = (task_id: string, lease_id: string) => this.request({ t: "lease_renew", task_id, lease_id });
  open = (a: { task_id: string; lease_id: string; session_id?: string; runner?: "claude" | "pi"; workspace?: Json }) =>
    this.request({ t: "session_open", session_id: a.session_id ?? newId(), runner: a.runner ?? "claude", workspace: null, ...a });

  /** Send one batch and wait for its `ack` or `nack` (the next one for that session). */
  async events(session_id: string, lease_id: string, events: { seq: number; ts?: string; type?: string; payload?: Json }[]) {
    const p = this.next((f) => (f.t === "ack" || f.t === "nack") && f.session_id === session_id, "ack/nack");
    this.send({
      t: "session_events",
      session_id,
      lease_id,
      events: events.map((e) => ({ ts: "t", type: "msg", payload: { seq: e.seq }, ...e })),
    });
    return (await p) as Frame;
  }
  /** Fire a batch without waiting for the reply. */
  fire(session_id: string, lease_id: string, events: { seq: number; ts?: string; type?: string; payload?: Json }[]) {
    this.send({
      t: "session_events",
      session_id,
      lease_id,
      events: events.map((e) => ({ ts: "t", type: "msg", payload: { seq: e.seq }, ...e })),
    });
  }

  /**
   * The whole happy path as a script: claim, open, `count` events in batches, then a result. Returns the ids and the
   * final ack. `afterOpen` runs before the first event (e.g. to observe a mid-run transcript).
   */
  async runTask(
    task_id: string,
    o: { count?: number; batch?: number; status?: "completed" | "failed" | "aborted"; stopBeforeResult?: boolean } = {},
  ) {
    const c = await this.claim(task_id);
    if (!c.ok) throw new Error(`claim failed: ${c.reason}`);
    const lease_id = c.lease_id as string;
    const session_id = newId();
    const op = await this.open({ task_id, lease_id, session_id });
    if (!op.ok) throw new Error(`open failed: ${op.reason}`);
    const count = o.count ?? 5;
    const batch = o.batch ?? 50;
    let ack: Frame | undefined;
    for (let s = 1; s <= count; s += batch) {
      ack = await this.events(
        session_id,
        lease_id,
        Array.from({ length: Math.min(batch, count - s + 1) }, (_, i) => ({ seq: s + i })),
      );
    }
    if (!o.stopBeforeResult) {
      ack = await this.events(session_id, lease_id, [
        { seq: count + 1, type: "result", payload: { status: o.status ?? "completed", summary: "done" } },
      ]);
    }
    return { lease_id, session_id, ack: must(ack, "ack") };
  }

  whenClosed(): Promise<void> {
    return this.closed ? Promise.resolve() : new Promise((r) => this.closeWaiters.push(r));
  }
  close(): void {
    this.ws.close();
  }
}

/** `onOffer` policies. */
/** Claim every offer at once; the `res` lands in the inbox. */
export const claimOffers = (f: Frame, w: FakeWorker) => w.send({ t: "claim", rid: newId(), task_id: f.task_id });
export const declineOffers =
  (reason = "workspace retained") =>
  (f: Frame, w: FakeWorker) =>
    w.send({ t: "decline", task_id: f.task_id, reason });
