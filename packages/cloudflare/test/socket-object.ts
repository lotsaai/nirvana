import type * as CF from "@cloudflare/workers-types";
import worker, { ControlObject } from "../src/worker.ts";

type Bindings = Parameters<typeof worker.fetch>[1];

export class SocketTestObject extends ControlObject {
  constructor(
    private readonly ctx: CF.DurableObjectState,
    env: Bindings,
  ) {
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS test_token (token TEXT NOT NULL)");
    const row = ctx.storage.sql.exec<{ token: string }>("SELECT token FROM test_token").toArray()[0];
    super(ctx, { ...env, NIRVANA_ADMIN_TOKEN: row?.token ?? env.NIRVANA_ADMIN_TOKEN });
  }

  override async fetch(request: Request): Promise<Response | CF.Response> {
    switch (new URL(request.url).pathname) {
      case "/cdn-cgi/local/r2/s3/bucket/key":
        return new Response(null, { status: 204 });
      case "/test/attachments": {
        const sockets = this.ctx.getWebSockets().filter((socket) => socket.readyState === WebSocket.OPEN);
        if (request.method === "POST") {
          const attachments = await request.json();
          if (!Array.isArray(attachments) || attachments.length !== sockets.length) throw new Error("expected one attachment per socket");
          for (const [index, socket] of sockets.entries()) socket.serializeAttachment(attachments[index]);
          return new Response(null, { status: 204 });
        }
        return Response.json(sockets.map((socket) => socket.deserializeAttachment()));
      }
      case "/test/rotate":
        this.ctx.storage.sql.exec("INSERT INTO test_token VALUES (?)", await request.text());
        return new Response(null, { status: 204 });
      default:
        return super.fetch(request);
    }
  }
}

export default {
  fetch(request: CF.Request, env: Bindings) {
    const { pathname } = new URL(request.url);
    if (pathname === "/test/rotate" || pathname === "/test/attachments") return env.CONTROL.getByName("control").fetch(request);
    const bindings = request.headers.has("test-local-r2") ? { ...env, LOCAL_R2: "1" } : env;
    if (request.headers.has("test-no-control")) {
      const CONTROL = new Proxy(env.CONTROL, {
        get() {
          throw new Error("Edge called CONTROL");
        },
      });
      return worker.fetch(request, { ...bindings, CONTROL });
    }
    return worker.fetch(request, bindings);
  },
};
