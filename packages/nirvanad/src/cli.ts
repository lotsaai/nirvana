#!/usr/bin/env bun
import { parseArgs } from "node:util";
import type { Json } from "@nirvana/protocol";
import { AdminClient, transcriptPages, type AdminRequest } from "./client.ts";

// `nirvana`: a thin admin client. Output is JSON, one object per line. Exit 0 on success, 1 on a refused request,
// 2 on bad usage. Environment: NIRVANA_ADMIN_TOKEN (required), NIRVANA_URL (default ws://127.0.0.1:7878/ws).

const USAGE = `usage:
  nirvana task create --title T --prompt P --repo R [--base-ref REF] [--tag X]... [--runner claude|pi|any] [--id UUID]
  nirvana task get <task-id>
  nirvana task list [--status S] [--limit N]
  nirvana task cancel <task-id>
  nirvana worker add [--host H] [--tag X]... [--runner claude|pi]... [--slots N]
  nirvana transcript <task-id> | --session <session-id> [--follow] [--after EVENT_ID]`;

class Usage extends Error {}

const parse = (argv: string[]) =>
  parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      title: { type: "string" },
      prompt: { type: "string" },
      repo: { type: "string" },
      "base-ref": { type: "string" },
      tag: { type: "string", multiple: true },
      runner: { type: "string", multiple: true },
      id: { type: "string" },
      status: { type: "string" },
      limit: { type: "string" },
      host: { type: "string" },
      slots: { type: "string" },
      session: { type: "string" },
      follow: { type: "boolean" },
      after: { type: "string" },
    },
  });
/** What `parseArgs` yields for these options (non-strict: a bare `--opt` is `true`). */
type Values = ReturnType<typeof parse>["values"];

function main(argv: string[]): Promise<number> {
  const { positionals, values } = parse(argv);
  return run(positionals, values);
}

const int = (v: Json | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Usage(`${name} must be an integer`);
  return n;
};
const opt = (o: { [k: string]: Json | undefined }) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
const out = (o: { [k: string]: Json | undefined }) => console.log(JSON.stringify(o));

async function run(pos: string[], v: Values): Promise<number> {
  let after: string | undefined;
  const [cmd, sub, arg] = pos;
  const token = process.env.NIRVANA_ADMIN_TOKEN;
  if (!token) throw new Usage("NIRVANA_ADMIN_TOKEN is required");
  let frame: AdminRequest;
  if (cmd === "task" && sub === "create") {
    if (!v.title || !v.prompt || !v.repo) throw new Usage("task create needs --title, --prompt and --repo");
    frame = {
      t: "task.create",
      ...opt({
        id: v.id,
        title: v.title,
        prompt: v.prompt,
        repo: v.repo,
        base_ref: v["base-ref"],
        runner: v.runner?.[0],
        required_tags: v.tag,
      }),
    };
  } else if (cmd === "task" && (sub === "get" || sub === "cancel") && arg) {
    frame = { t: `task.${sub}`, task_id: arg };
  } else if (cmd === "task" && sub === "list") {
    frame = { t: "task.list", ...opt({ status: v.status, limit: int(v.limit, "--limit") }) };
  } else if (cmd === "worker" && sub === "add") {
    frame = {
      t: "worker.add",
      ...opt({ host: v.host }),
      tags: v.tag ?? [],
      runners: v.runner ?? ["claude"],
      capacity: { slots: int(v.slots, "--slots") ?? 1 },
    };
  } else if (cmd === "transcript" && (sub || v.session) && pos.length <= 2) {
    const target = v.session ? { session_id: v.session } : { task_id: sub };
    after = typeof v.after === "string" ? v.after : undefined;
    if (!v.follow) frame = { t: "transcript.read", ...target };
    else return follow(token, { t: "transcript.follow", ...target, ...opt({ after_id: after }) });
  } else {
    throw new Usage("unknown command");
  }
  const c = await AdminClient.connect(process.env.NIRVANA_URL || "ws://127.0.0.1:7878/ws", token);
  try {
    if (frame.t === "transcript.read") {
      // Pages follow the session the first reply resolved to, not the task id.
      let first = true;
      for await (const page of transcriptPages(
        c,
        "session_id" in frame ? { session_id: frame.session_id } : { task_id: frame.task_id },
        after,
        1000,
      )) {
        const { t: _t, rid: _rid, ...rest } = page;
        out(first ? rest : { ok: page.ok, events: page.events });
        if (!page.ok) return 1;
        first = false;
      }
      return 0;
    }
    if (frame.t === "task.list") {
      // Follow `next` so no task is unreachable; one output line with every task.
      const all: Json[] = [];
      let r = await c.request(frame);
      while (r.ok) {
        if (Array.isArray(r.tasks)) all.push(...r.tasks);
        if (!r.next) break;
        r = await c.request({ ...frame, after: r.next });
      }
      if (!r.ok) {
        const { t: _t, rid: _rid, ...rest } = r;
        out(rest);
        return 1;
      }
      out({ ok: true, tasks: all, next: null });
      return 0;
    }
    const r = await c.request(frame);
    const { t: _t, rid: _rid, ...rest } = r;
    out(rest);
    return r.ok ? 0 : 1;
  } finally {
    c.close();
  }
}

/** Print the transcript as it is written: one JSON line per event, then a final line when the session ends. */
async function follow(token: string, frame: AdminRequest): Promise<number> {
  const c = await AdminClient.connect(process.env.NIRVANA_URL || "ws://127.0.0.1:7878/ws", token);
  const ended = new Promise<void>((resolve) => {
    c.onFrame((f) => {
      if (f.t === "event") out({ session_id: f.session_id, id: f.id, ts: f.ts, type: f.type, payload: f.payload });
      else if (f.t === "follow_end") {
        out({ end: f.reason, session_id: f.session_id });
        resolve();
      }
    });
    void c.whenClosed().then(resolve);
  });
  const r = await c.request(frame);
  if (!r.ok) {
    const { t: _t, rid: _rid, ...rest } = r;
    out(rest);
    c.close();
    return 1;
  }
  await ended;
  const dropped = c.closed !== null;
  c.close();
  if (dropped) {
    console.error("connection closed before the session ended");
    return 1;
  }
  return 0;
}

try {
  process.exit(await main(process.argv.slice(2)));
} catch (e) {
  if (e instanceof Usage) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  console.error((e as Error).message);
  process.exit(1);
}
