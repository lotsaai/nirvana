import { expect, test, vi, spyOn, onTestFinished } from "bun:test";
import { MAX_READ_BYTES } from "@nirvana/control-plane";
import { createControlLink } from "@nirvana/worker";
import WebSocket from "ws";
import { openWebSocket, postJson } from "../src/client.ts";
import { systemTime as time } from "../src/system.ts";
import { address, serve } from "./control.ts";

test("Bearer upgrade and worker subscription with automatic pong but no server pings", async () => {
  const listening = spyOn(Bun, "serve");
  onTestFinished(() => listening.mockRestore());
  const { control, controlUrl } = serve();
  expect(listening.mock.calls).toMatchObject([[{ websocket: { sendPings: false } }]]);
  const pong = Promise.withResolvers<null>();
  const link = createControlLink(
    { controlUrl, timeout: 1000, pingInterval: 10, pongTimeout: 1000 },
    {
      time,
      open: (url, token, events) =>
        openWebSocket(url, token, {
          ...events,
          ponged() {
            events.ponged();
            pong.resolve(null);
          },
        }),
    },
  );
  expect((await fetch(`${controlUrl}/rpc`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
  await expect(link.connect("wrong")).rejects.toThrow();
  const added = await control.admin("admin", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "worker_add", params: { host: "loopback" } }));
  const { result }: { result: { token: string } } = JSON.parse(added.text);
  const worker = await link.connect(result.token);
  try {
    await pong.promise;
    worker.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "worker_subscribe",
        params: { version: "1", capacity: 1, tags: { agents: ["pi"], os: "linux", arch: "x64", type: "host" } },
      }),
    );
    const reply = await worker.incoming[Symbol.asyncIterator]().next();
    if (reply.done) throw new Error("closed before subscription");
    expect(JSON.parse(reply.value)).toMatchObject({ id: 2, result: expect.any(String) });
  } finally {
    worker.close();
  }
});

test("binary JSON is not text and the server closes an oversized frame", async () => {
  const { controlUrl } = serve();
  const ws = new WebSocket(`${controlUrl.replace("http:", "ws:")}/rpc`, { headers: { Authorization: "Bearer admin" } });
  const reply = Promise.withResolvers<string>();
  const closed = Promise.withResolvers<number>();
  ws.once("message", (data) => reply.resolve(data.toString()));
  ws.on("error", (error) => reply.reject(error));
  ws.once("close", (code) => closed.resolve(code));
  ws.once("open", () => ws.send(Buffer.from('{"jsonrpc":"2.0","method":"job_list","id":1,"params":{}}')));
  try {
    expect(JSON.parse(await reply.promise)).toMatchObject({ error: { code: -32700 } });
    ws.send(new Uint8Array(MAX_READ_BYTES + 1));
    expect(await closed.promise).toBe(1009);
  } finally {
    ws.terminate();
  }
});

test("the client distinguishes binary frames from identical text on the wire", async () => {
  const server = Bun.serve({
    ...address,
    fetch(request, host) {
      if (!host.upgrade(request)) return new Response(null, { status: 400 });
    },
    websocket: {
      open(socket) {
        socket.sendBinary(Buffer.from("message"));
        socket.sendText("message");
      },
      message() {
        throw new Error("unexpected client message");
      },
    },
  });
  onTestFinished(() => server.stop(true));
  const link = createControlLink(
    { controlUrl: server.url.origin, timeout: 1000, pingInterval: 1000, pongTimeout: 1000 },
    { time, open: openWebSocket },
  );
  const worker = await link.connect("worker");
  try {
    const frames = worker.incoming[Symbol.asyncIterator]();
    expect((await frames.next()).value).toBe("");
    expect((await frames.next()).value).toBe("message");
  } finally {
    worker.close();
  }
});

test("postJson sends JSON and interrupts pending requests on timeout or caller cancellation", async () => {
  const entered = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  const server = Bun.serve({
    ...address,
    async fetch(request) {
      const body = await request.text();
      if (body === "{}") return Response.json([request.method, request.headers.get("content-type"), body]);
      entered.resolve(null);
      await release.promise;
      return new Response();
    },
  });
  const abort = new AbortController();
  try {
    const post = postJson(server.url.href, 2000);
    expect(JSON.parse(await post("{}", abort.signal))).toEqual(["POST", "application/json", "{}"]);
    const sent = post("[1]", abort.signal);
    await entered.promise;
    abort.abort(new Error("lost"));
    await expect(sent).rejects.toThrow("lost");
    await expect(postJson(server.url.href, 10)("[2]", new AbortController().signal)).rejects.toMatchObject({ name: "TimeoutError" });
  } finally {
    release.resolve(null);
    await server.stop(true);
  }
});

test("system timers use seconds, support cancellation and clamp rather than overflow", () => {
  vi.useFakeTimers({ now: 1000 });
  try {
    const fired: number[] = [];
    const mark = () => void fired.push(time.now().getTime());
    time.after(0.1, mark)();
    time.after(0.2, mark);
    time.after(2 ** 31, mark);
    vi.advanceTimersByTime(199);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual([1200]);
    vi.advanceTimersToNextTimer();
    expect(fired).toEqual([1200, 1000 + 2 ** 31 - 1]);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});
