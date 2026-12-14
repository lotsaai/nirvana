import { must } from "../src/must.ts";
import { afterEach, setDefaultTimeout, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveGroupMembers, quiesceGroup, readProcStat } from "../src/index.ts";
import { alive, gone, waitFor } from "./utils.ts";

// These tests start many processes; the default 5 s bound is arbitrary under load (they wait on observed state).
setDefaultTimeout(60_000);

// Finding 1: the processes an agent's tools start must be in the session's process group, or the daemon's quiesce
// cannot see them. Pi's own bash tool starts each command in a new group; the adapter's tool must not.

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});

test("a background process started by the real Pi bash tool is in the session's group and dies with its quiesce", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-pitool-"));
  mkdirSync(join(dir, "work"));
  const pidFile = join(dir, "sleep.pid");
  const doneFile = join(dir, "done");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "pi-tool-child.ts"), join(dir, "work"), pidFile, doneFile], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true, // the session's own group, as the supervisor spawns it
  });
  cleanup.push(async () => {
    await quiesceGroup(child.pid).catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  });
  await waitFor(() => existsSync(doneFile), "the tool call to finish");
  const sleepPid = Number(readFileSync(pidFile, "utf8").trim());
  expect(alive(sleepPid)).toBe(true);
  expect(must(readProcStat(sleepPid), "readProcStat(sleepPid)").pgrp).toBe(child.pid); // same group as the session child
  expect(liveGroupMembers(child.pid)).toContain(sleepPid);

  const q = await quiesceGroup(child.pid);
  expect(q.quiescent).toBe(true);
  await gone(sleepPid); // nothing the tool started survives
  expect(liveGroupMembers(child.pid)).toEqual([]);
});
