import { PING, PONG, type Model } from "@nirvana/nirvanad/model";

// The worker's one WebSocket (docs/design/v0.md, 5.5 and 5.8). The worker is connected only while the socket is open and
// its calls are answered. A closed socket and unanswered calls are the same state.

export type ConnectionTiming = { pingMs: number; pongMs: number; firstBackoffMs: number };
export const CONNECTION_TIMING: ConnectionTiming = { pingMs: 30_000, pongMs: 10_000, firstBackoffMs: 1000 };

export type ConnectionOptions = {
  url: string;
  token: string;
  stated: Model["socketQuery"];
  /**
   * The socket is open: renew every lease, expired ones included. False when a call was not answered. The worker is
   * connected only after this.
   */
  confirm: () => Promise<boolean>;
  /** Connected: send the pending reports, then claim. */
  onConnected: () => void;
  onNotification: (notification: "job_available" | "cancel") => void;
  /** Twice the lease lifetime. */
  maxBackoffMs: () => number;
  log: (message: string) => void;
  timing?: Partial<ConnectionTiming>;
};

// Bun's WebSocket takes headers; the browser's type hides that.
const BunSocket = WebSocket as object as new (url: string, options: { headers: { [name: string]: string } }) => WebSocket;

export function createConnection(o: ConnectionOptions) {
  const timing = { ...CONNECTION_TIMING, ...o.timing };
  let socket: WebSocket | null = null;
  let connected = false;
  let stopped = false;
  /** Failed attempts since the worker was last connected. The first attempt after a loss is made at once. */
  let failures = 0;
  let reopen: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let pong: ReturnType<typeof setTimeout> | undefined;

  function open(): void {
    const query = new URLSearchParams({
      version: o.stated.version,
      tags: JSON.stringify(o.stated.tags),
      capacity: String(o.stated.capacity),
    });
    const url = `${o.url.replace(/^http/u, "ws").replace(/\/$/u, "")}/socket?${query}`;
    const ws = new BunSocket(url, { headers: { authorization: `Bearer ${o.token}` } });
    socket = ws;
    ws.onopen = () => void opened(ws);
    ws.onmessage = ({ data }) => {
      if (ws !== socket) return;
      if (data === PONG) clearTimeout(pong);
      else if (data === "job_available" || data === "cancel") o.onNotification(data);
    };
    ws.onclose = () => lost(ws, "the socket closed");
  }

  async function opened(ws: WebSocket): Promise<void> {
    ping = setInterval(() => {
      ws.send(PING);
      clearTimeout(pong);
      pong = setTimeout(() => lost(ws, "no pong arrived"), timing.pongMs);
    }, timing.pingMs);
    const confirmed = await o.confirm().catch((e: Error) => {
      o.log(`confirming the leases failed: ${e.message}`);
      return false;
    });
    if (ws !== socket) return;
    if (!confirmed) return lost(ws, "the leases could not be confirmed");
    connected = true;
    failures = 0;
    o.onConnected();
  }

  /** The worker is disconnected. It closes a socket that is still open and tries again. */
  function lost(ws: WebSocket, reason: string): void {
    if (ws !== socket) return;
    socket = null;
    connected = false;
    clearInterval(ping);
    clearTimeout(pong);
    ws.close();
    if (stopped) return;
    const delay = failures === 0 ? 0 : Math.min(timing.firstBackoffMs * 2 ** (failures - 1), o.maxBackoffMs());
    failures++;
    o.log(`disconnected: ${reason}; opening the socket again in ${delay} ms`);
    reopen = setTimeout(open, delay);
  }

  return {
    start: open,
    get connected(): boolean {
      return connected;
    },
    /** A call was not answered, or was refused `not_connected`. */
    disconnect(reason: string): void {
      if (socket) lost(socket, reason);
    },
    stop(): void {
      stopped = true;
      clearTimeout(reopen);
      if (socket) lost(socket, "stopping");
    },
  };
}
export type Connection = ReturnType<typeof createConnection>;
