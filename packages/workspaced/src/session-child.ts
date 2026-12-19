import { closeSync, linkSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, ResultEnvelope, SessionSpec } from "@nirvana/agents";
import type { Json } from "@nirvana/protocol";
import type { Workspace } from "@nirvana/workspace";
import { CHILD_PID_FILE, RESULT_FILE, SPEC_FILE, isUsableIdentity, readProcStat, type ChildIdentity } from "./identity.ts";

// The session child: one process per session, spawned detached (its own process group, like packages/workspace's
// exec.ts) as `session-child.ts <dir>`. It publishes its identity, runs the adapter, appends one JSON line per adapter
// envelope to events.jsonl and writes result.json. It never talks to the daemon; the daemon tails the files.

/** The daemon writes this next to the child before it spawns it (`spec.json`). */
export type AdapterChoice = { kind: "claude" | "pi" } | { module: string; export?: string };
export type ChildSpec = { adapter: AdapterChoice; spec: SessionSpec; workspace: Workspace };

export const QUESTION_SUMMARY = "agent asked a question; answers are M4";

/**
 * Publish `{pid, pgid, pid_start}` atomically: write `child.pid.tmp.<pid>`, then `link()` it to `child.pid`. The file
 * appears whole or not at all, and `EEXIST` means another child already owns this session (`lost`).
 */
export function publishIdentity(dir: string): "won" | "lost" {
  const st = readProcStat(process.pid);
  if (!st) throw new Error("cannot read /proc/self/stat");
  const candidate: Json = { pid: process.pid, pgid: st.pgrp, pid_start: st.start };
  if (!isUsableIdentity(candidate)) throw new Error(`not a process group leader (pid ${process.pid}, pgid ${st.pgrp}): refusing to run`);
  const id: ChildIdentity = candidate;
  const tmp = join(dir, `${CHILD_PID_FILE}.tmp.${process.pid}`);
  writeFileSync(tmp, JSON.stringify(id), { mode: 0o600 });
  try {
    linkSync(tmp, join(dir, CHILD_PID_FILE));
    return "won";
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return "lost";
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {}
  }
}

/** temp + rename: a reader sees the whole file or none. */
export function writeFileAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

/** An adapter run that settled `waiting` (it asked a question) is a failed result: answers are M4. Workspace kept. */
export function toResult(r: ResultEnvelope): { [key: string]: Json } {
  const plain: { [key: string]: Json } = JSON.parse(JSON.stringify(r)); // what is written is JSON anyway
  return r.status === "waiting" ? { ...plain, status: "failed", summary: QUESTION_SUMMARY } : plain;
}

async function loadAdapter(c: ChildSpec): Promise<AgentAdapter> {
  if ("module" in c.adapter) {
    // fakes in tests only: the daemon takes the module from NIRVANA_TEST_ADAPTER, never from a task
    const mod = await import(c.adapter.module);
    const v = mod[c.adapter.export ?? "default"];
    return typeof v === "function" ? await v(c.spec) : v;
  }
  const agents = await import("@nirvana/agents");
  return c.adapter.kind === "claude" ? agents.createClaudeAdapter() : agents.createPiAdapter();
}

/** Run the session in `dir`. Returns the process exit code. */
export async function runChild(dir: string): Promise<number> {
  if (publishIdentity(dir) === "lost") return 0; // another child owns this session: no events, no result
  let log = -1;
  const fail = (summary: string) => writeFileAtomic(join(dir, RESULT_FILE), JSON.stringify({ status: "failed", summary }));
  try {
    const c = JSON.parse(readFileSync(join(dir, SPEC_FILE), "utf8")) as ChildSpec;
    log = openSync(join(dir, "events.jsonl"), "a", 0o600);
    const adapter = await loadAdapter(c);
    const run = adapter.start(c.spec, c.workspace);
    for await (const env of run.events) {
      const { type, ...payload } = env.event;
      writeSync(log, `${JSON.stringify({ id: env.id, ts: env.ts, type, payload })}\n`);
    }
    writeFileAtomic(join(dir, RESULT_FILE), JSON.stringify(toResult(await run.result())));
    return 0;
  } catch (e) {
    try {
      fail(`session child failed: ${(e as Error).message}`);
    } catch {}
    return 1;
  } finally {
    if (log >= 0) closeSync(log);
  }
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: session-child.ts <session-dir>");
    process.exit(2);
  }
  process.exit(await runChild(dir));
}
