import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { existsSync } from "node:fs";
import { must, until } from "./helpers.ts";
import { fault, fixture } from "./worker-probe.ts";

export async function checkpointStream(url: string, dir: string) {
  const f = await fixture(url, dir);
  const first = await f.worker("asking");
  const second = await f.worker("answering");
  try {
    const id = await f.submit("question");
    first.start();
    const asked = await f.state(id, "input_required");
    const source = asked.executions[0];
    ok(source && source.result?.reason === "input_required");
    await first.stop();
    equal(existsSync(second.config.checkoutsDir), false);
    const suffix = `/executions/${source.id}/checkpoint`;
    await fault(url, second, { method: "GET", suffix, mode: "stall", remaining: 1 });
    await fault(url, second, { method: "GET", suffix, mode: "stream" });
    const reply = await f.admin.jobs({ id }).comments.post({ text: "left" });
    ok(reply.data);
    second.start();
    const resumed = await f.state(reply.data.id, "completed");
    const reads = (await f.calls()).filter((c) => c.worker === second.config.name && c.path === suffix && c.method === "GET");
    deepStrictEqual(
      reads.map((c) => c.status),
      [200, 200],
      "retry a stalled stream, not a progressing transfer longer than two seconds",
    );
    const [stalled, streaming] = reads;
    ok(stalled && streaming && streaming.at - stalled.at >= 2000, "premature checkpoint retry");
    deepStrictEqual(second.starts(), ["reply:resume:left:"], "restore the source transcript on another worker");
    const result = resumed.executions[0]?.result;
    ok(result?.reason === "completed" && result.pr);
    equal(result.pr, source.result.pr);
    equal(f.prs().find((pr) => pr.url === result.pr)?.draft, false);
  } finally {
    await second.dispose();
    await first.dispose();
  }
}

export async function daemonTimers(url: string, dir: string, busy = false) {
  const f = await fixture(url, dir);
  // A transport peer can withhold pong without changing control-object behavior or waiting 5 minutes.
  const scale = busy ? 10 : 40;
  const slack = 40; // Wall-clock scheduling and local socket overhead, in milliseconds.
  const leaseTtl = 2;
  const attempts: number[] = [];
  const pingTimes: number[] = [];
  let closed = 0;
  let reject = false;
  let answerPings = true;
  const opens: number[] = [];
  const claims: number[] = [];
  const pings: string[] = [];
  let socket: Bun.ServerWebSocket<undefined> | undefined;
  const peer = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request, server) {
      const path = new URL(request.url).pathname;
      if (path === "/socket") {
        attempts.push(performance.now());
        if (!reject && server.upgrade(request, { data: undefined })) return;
        return new Response(null, { status: 503 });
      }
      if (path === "/leases" && request.method === "POST") {
        claims.push(performance.now());
        if (busy && claims.length === 2) {
          socket?.send("job_available");
          await Bun.sleep(80);
          socket?.send("job_available");
        }
        return Response.json({ lease_ttl: leaseTtl, notify_interval: 5, leases: [] });
      }
      return new Response(null, { status: 404 });
    },
    websocket: {
      open(ws) {
        socket = ws;
        opens.push(performance.now());
      },
      close() {
        closed = performance.now();
      },
      message(ws, message) {
        pingTimes.push(performance.now());
        pings.push(String(message));
        if (answerPings) ws.send("pong");
      },
    },
  });
  const w = await f.worker("timers", { timers: scale, endpoint: peer.url.origin });
  try {
    w.start();
    await until(() => claims.length >= 1 && pings.length >= 1, "initial claim and keepalive");
    equal(pings[0], "ping");
    equal(attempts.length, 1);
    const notice = performance.now();
    const initial = claims.length;
    socket?.send("job_available");
    await until(() => claims.length > initial, "delayed notification claim");
    const notified = must(claims[initial], "notification claim");
    ok(notified - notice >= 5000 / scale - slack, "claim before notify_interval");
    if (busy) {
      await until(() => claims.length > initial + 1, "coalesced follow-up claim");
      ok(must(claims[initial + 1], "follow-up") - notified >= 80, "overlapping lease_acquire calls");
      // Observe through both notification deadlines but before any periodic claim.
      await until(() => pingTimes.length >= 2, "next keepalive");
      equal(claims.length, initial + 2, "§5.4 more than one follow-up for notices during a claim");
      return;
    }
    await until(() => claims.length > initial + 1, "periodic claim without another notification");
    const periodic = must(claims[initial + 1], "periodic claim");
    ok(periodic - notified <= 300_000 / scale + slack, "more than five minutes between claims");
    equal(attempts.length, 1, "valid pong did not keep socket connected");
    const pingCount = pings.length;
    answerPings = false;
    reject = true;
    await until(() => attempts.length >= 7 && closed > 0, "pong loss and reconnect backoff");
    equal(opens.length, 1);
    const missed = must(pingTimes[pingCount], "no ping issued during pong loss");
    const prior = must(pingTimes[pingCount - 1], "previous ping");
    ok(Math.abs(missed - prior - 30_000 / scale) <= slack, "ping cadence");
    ok(Math.abs(closed - missed - 10_000 / scale) <= slack, "pong timeout");
    ok(Math.abs(must(attempts[1], "first reconnect") - closed) <= slack, "reconnect was not immediate");
    ok(
      claims.every((at) => at <= closed),
      "claim while socket could not reconnect",
    );
    const maxBackoff = (2 * leaseTtl * 1000) / scale;
    for (let i = 2; i < attempts.length; i++) {
      const delay = must(attempts[i], "reconnect") - must(attempts[i - 1], "previous attempt");
      ok(delay >= 1 && delay <= maxBackoff + slack, `invalid reconnect backoff: ${delay}ms`);
    }
    const beforeReconnect = claims.length;
    reject = false;
    answerPings = true;
    await until(() => opens.length === 2 && claims.length > beforeReconnect, "connected again and claimed");
  } finally {
    await w.stop();
    await peer.stop(true);
  }
}
