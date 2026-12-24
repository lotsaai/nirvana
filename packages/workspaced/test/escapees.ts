import { readFileSync } from "node:fs";
import { EXECUTION_ENV } from "../src/features/processes";

// Bun.spawn returns a pid before the child has exec'd, and `setsid` is a pid before it has called setsid(2). Until then
// /proc shows the spawner's comm, environment and group. Fixtures and tests call these before they publish or read a pid.

/** Block until `pid` has exec'd `comm` and, if given, its environment holds the entry `env` ("KEY=value"). */
export function waitForExec(pid: number, comm: string, env?: string, timeoutMs = 10_000): void {
  waitUntil(() => isExec(pid, comm, env), `pid ${pid} to exec ${comm}`, timeoutMs);
}

/**
 * Block until `pid` has really left its spawner's session: it is its own session leader and has exec'd `comm`.
 * Until setsid(2) has run it is still in the spawner's group and dies with it. It must also carry this process's
 * session marker (if it has one), as a real escapee does.
 */
export function waitForEscaped(pid: number, comm: string, timeoutMs = 10_000): void {
  const marker = process.env[EXECUTION_ENV];
  const env = marker === undefined ? undefined : `${EXECUTION_ENV}=${marker}`;
  waitUntil(() => isExec(pid, comm, env) && isSessionLeader(pid), `pid ${pid} to become session leader running ${comm}`, timeoutMs);
}

function waitUntil(done: () => boolean, what: string, timeoutMs: number): void {
  const end = Date.now() + timeoutMs;
  while (!done()) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    Bun.sleepSync(5);
  }
}

function isExec(pid: number, comm: string, env: string | undefined): boolean {
  try {
    if (readFileSync(`/proc/${pid}/comm`, "utf8").trim() !== comm) return false;
    return env === undefined || readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(env);
  } catch {
    return false; // not there yet
  }
}

function isSessionLeader(pid: number): boolean {
  try {
    // the stat fields after the last ')' (comm may contain parens): state ppid pgrp session ...
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]) === pid;
  } catch {
    return false;
  }
}
