import { control } from "../../../packages/nirvanad/src/lib/control.ts";
import app, { ControlObject as Control } from "./clock.ts";

declare const WebSocketPair: new () => { 1: Parameters<Control["ctx"]["acceptWebSocket"]>[0] };
let mutation = "";

export default {
  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith("/mutant/")) return app.fetch(request);
    const response = await control().fetch(`https://replay${pathname}`, { method: "POST" });
    return new Response(await response.text(), { status: response.status });
  },
};

export class ControlObject extends Control {
  override fetch(request: Parameters<Control["fetch"]>[0]) {
    const match =
      /^\/mutant\/(heavy-blocking|expiry|fence|not-connected|publication-verification|pr-exclusivity|notify-throttle|continuation-tags|checkpoint-access)$/u.exec(
        new URL(request.url).pathname,
      );
    if (!match) return super.fetch(request);
    mutation = match[1] ?? "";
    return new Response(mutation);
  }

  override async transcriptRead(...args: Parameters<Control["transcriptRead"]>) {
    const result = await super.transcriptRead(...args);
    if (mutation === "checkpoint-access" && "refusal" in result && result.refusal === "stale_lease") {
      const checkpoint = await this.env.TRANSCRIPTS.get(args[1].execution_id);
      return { body: checkpoint?.body ?? null };
    }
    return result;
  }

  override leaseAcquire(...[worker, bid]: Parameters<Control["leaseAcquire"]>) {
    if (mutation === "heavy-blocking") return super.leaseAcquire(worker, { ...bid, tags: { ...bid.tags, role: "light" } });
    if (mutation !== "not-connected" || this.ctx.getWebSockets(worker).length > 0) return super.leaseAcquire(worker, bid);
    // Let a claim proceed without a socket opened by the caller. Run the real allocation.
    const { 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [worker]);
    try {
      return super.leaseAcquire(worker, bid);
    } finally {
      server.close(1000, "mutation");
    }
  }

  override jobFinished(...[worker, held, result]: Parameters<Control["jobFinished"]>) {
    if (mutation === "publication-verification" && result.reason === "completed" && result.commit !== undefined) {
      // Apply the no-push settlement path to an unverified pushed commit.
      const { commit: _commit, pr: _pr, ...withoutCommit } = result;
      const reply = super.jobFinished(worker, held, withoutCommit);
      if (!("refusal" in reply)) {
        this.ctx.storage.sql.exec("UPDATE executions SET result = ? WHERE id = ?", JSON.stringify(result), held.execution_id);
      }
      return reply;
    }
    if (mutation === "expiry") {
      // Permit a finish at its exact deadline.
      const now = Date.now;
      Date.now = () => now() - 1;
      try {
        return super.jobFinished(worker, held, result);
      } finally {
        Date.now = now;
      }
    }
    if (mutation === "fence") {
      // Resolve a reassigned lease by job rather than fencing its former execution.
      const current = this.ctx.storage.sql
        .exec<{ execution_id: typeof held.execution_id; lease_id: typeof held.lease_id }>(
          `SELECT e.id AS execution_id, active.id AS lease_id
         FROM leases AS old JOIN leases AS active ON active.job_id = old.job_id
         JOIN executions AS e ON e.lease_id = active.id
         WHERE old.id = ? AND old.worker_id = ? AND old.release_reason = 'reassigned'
           AND active.released_at IS NULL AND active.worker_id = ?`,
          held.lease_id,
          worker,
          worker,
        )
        .toArray()[0];
      if (current) return super.jobFinished(worker, current, result);
    }
    return super.jobFinished(worker, held, result);
  }

  override reply(...args: Parameters<Control["reply"]>) {
    const answer = super.reply(...args);
    if (mutation === "continuation-tags") {
      this.ctx.storage.sql.exec(
        `UPDATE jobs SET required_tags = json_set(required_tags, '$.agents', json_array('pi','claude')) WHERE reply_id IS NOT NULL`,
      );
    }
    return answer;
  }

  private creations = 0;

  override createJob(request: Parameters<Control["createJob"]>[0]) {
    const original = super.createJob(request);
    if (mutation === "notify-throttle" && "created" in original && original.created && ++this.creations === 2) {
      for (const socket of this.ctx.getWebSockets()) socket.send("job_available");
    }
    if (mutation !== "pr-exclusivity" || !("job_id" in original) || !original.job_id) return original;
    // Bypass both the occupancy lookup and its SQL uniqueness backstop.
    const { sql } = this.ctx.storage;
    const old = sql.exec<{ target_pr: string }>("SELECT target_pr FROM jobs WHERE id = ?", original.job_id).one();
    const indexes = sql.exec<{ name: string; unique: number; partial: number }>("PRAGMA index_list(jobs)").toArray();
    for (const index of indexes) {
      if (!index.unique || !index.partial) continue;
      const name = `"${index.name.replaceAll('"', '""')}"`;
      const columns = sql.exec<{ name: string }>(`PRAGMA index_info(${name})`).toArray();
      if (columns.length === 1 && columns[0]?.name === "target_pr") sql.exec(`DROP INDEX ${name}`);
    }
    sql.exec("UPDATE jobs SET target_pr = NULL WHERE id = ?", original.job_id);
    try {
      return super.createJob(request);
    } finally {
      sql.exec("UPDATE jobs SET target_pr = ? WHERE id = ?", old.target_pr, original.job_id);
    }
  }
}
