import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Json } from "@nirvana/protocol";

export const CHILD_PID_FILE = "child.pid";
export const RESULT_FILE = "result.json";
export const SPEC_FILE = "spec.json";

/** What a session child publishes about itself before it runs the adapter. `pid_start` is /proc/<pid>/stat field 22. */
export type ChildIdentity = { pid: number; pgid: number; pid_start: number };

export type ProcStat = { state: string; pgrp: number; start: number };

/**
 * `/proc/<pid>/stat`, or null when there is no such process. The line is parsed after its last `)` (the command name
 * may contain spaces and parentheses): field 3 is the state, field 5 the process group, field 22 the start time.
 */
export function readProcStat(pid: number): ProcStat | null {
  let text: string;
  try {
    text = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    return null;
  }
  const f = text.slice(text.lastIndexOf(")") + 2).split(" ");
  const state = f[0];
  const pgrp = Number(f[2]);
  const start = Number(f[19]);
  if (!state || !Number.isInteger(pgrp) || !Number.isInteger(start)) return null;
  return { state, pgrp, start };
}

/**
 * An identity is usable only if it can never name "every process" or init's group, and the child leads its own group
 * (pid == pgid): the reuse argument in `leaderStatus` depends on that.
 */
export function isUsableIdentity(x: Json): x is ChildIdentity {
  if (x === null || typeof x !== "object" || Array.isArray(x)) return false;
  const { pid, pgid, pid_start } = x;
  return (
    typeof pid === "number" &&
    typeof pid_start === "number" &&
    Number.isSafeInteger(pid) &&
    Number.isSafeInteger(pid_start) &&
    pid > 1 &&
    pid === pgid &&
    pid_start > 0
  );
}

/** The published identity of the session in `dir`, or null if none is published (the file appears whole, by `link()`). */
export function readChildIdentity(dir: string): ChildIdentity | null {
  try {
    const v: Json = JSON.parse(readFileSync(join(dir, CHILD_PID_FILE), "utf8"));
    return isUsableIdentity(v) ? { pid: v.pid, pgid: v.pgid, pid_start: v.pid_start } : null;
  } catch {
    return null;
  }
}

/**
 * - `alive`: the leader process exists with the recorded start time.
 * - `gone`: no such process, or only a zombie. The group may still have members (grandchildren); they are ours:
 *   the group leader's pid cannot be handed to a new process while any member keeps the group, so nobody else
 *   can have a group with this id.
 * - `reused`: a process with the leader's pid exists but started at another time. The old group was empty when the
 *   number was reused, so the pgid names someone else's group: never signal it.
 */
export function leaderStatus(id: { pid: number; pidStart: number }): "alive" | "gone" | "reused" {
  const st = readProcStat(id.pid);
  if (st === null) return "gone";
  if (st.start !== id.pidStart) return "reused";
  return st.state === "Z" || st.state === "X" ? "gone" : "alive";
}
