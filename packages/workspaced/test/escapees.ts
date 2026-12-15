import { readFileSync } from "node:fs";

/**
 * Block until `pid` has really left its spawner's session: it is its own session leader and has exec'd `comm`.
 * `setsid sleep N` is a pid before it is an escapee: until setsid(2) has run it is still in the spawner's group and dies with it.
 * Fixtures must call this before they publish an escapee pid.
 */
export function waitForEscaped(pid: number, comm: string, timeoutMs = 10_000): void {
  const end = Date.now() + timeoutMs;
  for (;;) {
    if (isEscaped(pid, comm)) return;
    if (Date.now() > end) throw new Error(`pid ${pid} did not become session leader running ${comm} within ${timeoutMs}ms`);
    Bun.sleepSync(5);
  }
}

function isEscaped(pid: number, comm: string): boolean {
  try {
    const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    // the stat fields after the last ')' (comm may contain parens): state ppid pgrp session ...
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const session = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
    return name === comm && session === pid;
  } catch {
    return false; // not there yet
  }
}
