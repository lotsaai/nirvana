import { env } from "cloudflare:workers";
import { REQUEST_BODY_LIMIT } from "./worker-limit.ts";
import clock from "./clock.ts";
export { ControlObject } from "./clock.ts";

export type Call = {
  path: string;
  method: string;
  body: string;
  at: number;
  worker: string;
  uploaded?: number;
  status?: number;
  upstreamStatus?: number;
  response?: string;
  answeredAt?: number;
};
export type Fault = {
  worker: string;
  method: string;
  suffix: string;
  mode: "block" | "lose" | "lose-nonempty" | "timeout" | "stream" | "stall" | "delay-ack";
  remaining?: number;
};
const events: Call[] = [];
const faults: Fault[] = [];
const workers = new Map<string, string>();

export default {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const fixture = /^\/fixture-checkpoint\/([0-9a-f-]+)$/u.exec(path)?.[1];
    if (fixture) {
      const stored = await env.TRANSCRIPTS.get(fixture);
      if (!stored) return new Response(null, { status: 404 });
      return new Response(await stored.arrayBuffer());
    }
    if (path === "/events") return Response.json(events);
    if (path === "/fault") {
      const fault: Fault = await request.json();
      faults.push(fault);
      return new Response("armed");
    }
    if (path === "/clear-faults") {
      faults.length = 0;
      return new Response("cleared");
    }
    if (path !== "/socket" && !path.startsWith("/leases") && !path.startsWith("/executions/")) return clock.fetch(request);
    const authorization = request.headers.get("authorization") ?? "";
    if (path === "/socket") workers.set(authorization, new URL(request.url).searchParams.get("version") ?? "");
    const worker = workers.get(authorization) ?? "";
    const { method } = request;
    const body = request.headers.get("content-type")?.includes("application/json") ? await request.clone().text() : "";
    const call: Call = { path, method, body, worker, at: performance.now() };
    events.push(call);
    const fault = faults.find((f) => f.worker === worker && f.method === method && path.endsWith(f.suffix) && f.remaining !== 0);
    const answer = (r: Response) => {
      call.status = r.status;
      call.answeredAt = performance.now();
      return r;
    };
    const consume = () => {
      if (fault?.remaining !== undefined) fault.remaining--;
    };
    const unavailable = () => answer(new Response(null, { status: 503 }));
    if (fault?.mode === "block") {
      consume();
      return unavailable();
    }
    if (method === "PUT" && path.endsWith("/checkpoint")) {
      call.uploaded = (await request.clone().arrayBuffer()).byteLength;
      if (call.uploaded > REQUEST_BODY_LIMIT) return answer(new Response(null, { status: 413 }));
    }
    if (fault?.mode === "delay-ack") {
      consume();
      const response = await clock.fetch(request);
      call.upstreamStatus = response.status;
      const { promise, resolve } = Promise.withResolvers<undefined>();
      setTimeout(resolve, 1000);
      await promise;
      return answer(response);
    }
    const reply = await clock.fetch(request);
    call.upstreamStatus = reply.status;
    if (reply.headers.get("content-type")?.includes("application/json")) call.response = await reply.clone().text();
    if ((fault?.mode === "stream" || fault?.mode === "stall") && reply.ok) {
      consume();
      const bytes = new Uint8Array(await reply.arrayBuffer());
      const delay = fault.mode === "stall" ? 2600 : 800;
      let offset = 0;
      return answer(
        new Response(
          new ReadableStream({
            async pull(controller) {
              if (offset) {
                const { promise, resolve } = Promise.withResolvers<undefined>();
                setTimeout(() => resolve(undefined), delay);
                await promise;
              }
              const end = Math.min(bytes.length, offset + Math.ceil(bytes.length / 4));
              controller.enqueue(bytes.subarray(offset, end));
              offset = end;
              if (end === bytes.length) controller.close();
            },
          }),
          { headers: reply.headers },
        ),
      );
    }
    if (fault?.mode === "lose-nonempty" && reply.ok && call.response) {
      const allocation: { leases: object[] } = JSON.parse(call.response);
      if (!allocation.leases.length) return answer(reply);
      consume();
      const { promise, resolve } = Promise.withResolvers<undefined>();
      setTimeout(() => resolve(undefined), 4000);
      await promise;
      return unavailable();
    }
    if (fault?.mode === "lose" && reply.ok) {
      consume();
      return unavailable();
    }
    if (fault?.mode === "timeout" && reply.ok) {
      consume();
      const { promise, resolve } = Promise.withResolvers<undefined>();
      setTimeout(() => resolve(undefined), 4000);
      await promise;
    }
    return answer(reply);
  },
};
