import { env } from "cloudflare:workers";
import app, { ControlObject as Control } from "../../../packages/nirvanad/src/worker.ts";
import { control } from "../../../packages/nirvanad/src/lib/control.ts";

// Only the local replay entry point loads this clock.
const epoch = 1_800_000_000_000;
let now = epoch;
Date.now = () => now;

export class ControlObject extends Control {
  override fetch(request: Parameters<Control["fetch"]>[0]) {
    const path = new URL(request.url).pathname;
    if (path === "/tick") {
      now += 1000;
      return new Response(String(now));
    }
    const { sql } = this.ctx.storage;
    if (path === "/monitor") {
      sql.exec("CREATE TABLE IF NOT EXISTS replay_writes (execution_id TEXT NOT NULL)");
      sql.exec(`CREATE TRIGGER IF NOT EXISTS replay_result AFTER UPDATE OF result ON executions
        WHEN NEW.result IS NOT NULL BEGIN INSERT INTO replay_writes VALUES(NEW.id); END`);
      return new Response("ready");
    }
    if (path === "/reset") {
      for (const socket of this.ctx.getWebSockets()) {
        if (socket.readyState === 1) socket.close(1000, "trace reset");
      }
      this.ctx.storage.transactionSync(() => {
        sql.exec("UPDATE jobs SET reply_id = NULL");
        for (const table of ["replay_writes", "executions", "leases", "comments", "jobs", "workers"]) sql.exec(`DELETE FROM ${table}`);
        for (const [key] of this.ctx.storage.kv.list()) this.ctx.storage.kv.delete(key);
      });
      now = epoch;
      return new Response(String(now));
    }
    if (path !== "/observe") return super.fetch(request);
    return Response.json({
      jobs: sql.exec("SELECT * FROM jobs ORDER BY id").toArray(),
      leases: sql.exec("SELECT * FROM leases ORDER BY id").toArray(),
      executions: sql.exec("SELECT * FROM executions ORDER BY id").toArray(),
      comments: sql.exec("SELECT * FROM comments ORDER BY id").toArray(),
      workers: sql.exec("SELECT id, host, version, capacity, tags FROM workers ORDER BY id").toArray(),
      writes: sql.exec("SELECT execution_id FROM replay_writes ORDER BY execution_id").toArray(),
    });
  }
}

export default {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    const fixture = /^\/fixture-checkpoint\/([0-9a-f-]+)$/u.exec(path)?.[1];
    if (fixture) {
      const stored = await env.TRANSCRIPTS.get(fixture);
      if (!stored) return new Response(null, { status: 404 });
      return new Response(await stored.arrayBuffer());
    }
    if (path === "/checkpoints" && request.method === "GET") {
      const page = await env.TRANSCRIPTS.list();
      if (page.truncated) throw new Error("Replay exceeded checkpoint list limit");
      return Response.json(page.objects.map(({ key }) => key).sort());
    }
    if (path === "/reset" && request.method === "POST") {
      let cursor: string | undefined;
      do {
        const page = await env.TRANSCRIPTS.list({ cursor });
        if (page.objects.length) await env.TRANSCRIPTS.delete(page.objects.map(({ key }) => key));
        cursor = page.truncated ? page.cursor : undefined;
      } while (cursor !== undefined);
    } else if (!["/tick", "/monitor", "/observe"].includes(path)) return app.fetch(request);
    const reply = await control().fetch(`https://replay${path}`);
    return new Response(await reply.text(), { status: reply.status });
  },
};
