import { must } from "../../lib/must.ts";
import { afterEach, setDefaultTimeout, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readProcStat } from "./identity.ts";
import { EXECUTION_ENV, markedMembers, quiesceGroup, stopProcesses } from "./quiesce.ts";
import { waitForExec } from "../../../test/escapees.ts";
import type { ExecutionId } from "@nirvana/nirvanad/model";
import { brand } from "../../../test/helpers.ts";
import { alive, gone, waitFor } from "../../../test/utils.ts";

// These tests start many processes; the default 5 s bound is arbitrary under load (they wait on observed state).
setDefaultTimeout(60_000);

// The environment marker plus a /proc sweep: processes that left the session's process group (a setsid'd tool command,
// a double-forked orphan) are still found and killed by the session's quiesce.

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const killLater = (pid: number) =>
  cleanup.push(() => {
    try {
      process.kill(pid, "SIGKILL"); // a process this test started, by the pid it printed
    } catch {}
  });

/** A session-like child (own group) with the marker, plus the two escapees it starts. */
async function sessionWithEscapees(id: string) {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-mark-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const prefix = join(dir, "p");
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../../../test/marker-child.ts"), prefix], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    env: { PATH: must(process.env.PATH, "process.env.PATH"), HOME: must(process.env.HOME, "process.env.HOME"), [EXECUTION_ENV]: id },
  });
  killLater(child.pid);
  await waitFor(() => existsSync(`${prefix}.ready`), "the escapees to start");
  const setsid = Number(readFileSync(`${prefix}.setsid`, "utf8"));
  const orphan = Number(readFileSync(`${prefix}.orphan`, "utf8").trim());
  killLater(setsid);
  killLater(orphan);
  return { child, setsid, orphan };
}
const sleeperWith = (value: string) => {
  const p = Bun.spawn(["sleep", "300"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
    env: { PATH: must(process.env.PATH, "process.env.PATH"), [EXECUTION_ENV]: value },
  });
  killLater(p.pid);
  waitForExec(p.pid, "sleep", `${EXECUTION_ENV}=${value}`); // until it has exec'd, /proc shows our own environment
  return p.pid;
};

test("the escapees really are outside the session's group (the reason the sweep exists): the group kill alone leaves them", async () => {
  const id = brand<ExecutionId>(crypto.randomUUID());
  const s = await sessionWithEscapees(id);
  expect(must(readProcStat(s.setsid), "readProcStat(s.setsid)").pgrp).not.toBe(s.child.pid);
  expect(must(readProcStat(s.orphan), "readProcStat(s.orphan)").pgrp).not.toBe(s.child.pid);
  expect((await quiesceGroup(s.child.pid)).quiescent).toBe(true); // the group itself is empty ...
  expect(alive(s.setsid)).toBe(true); // ... and they are still running
  expect(alive(s.orphan)).toBe(true);
});

test("stopProcesses kills the setsid'd grandchild and the double-forked orphan, and reports quiescent", async () => {
  const id = brand<ExecutionId>(crypto.randomUUID());
  const s = await sessionWithEscapees(id);
  expect(markedMembers(id).sort()).toEqual([s.child.pid, s.setsid, s.orphan].sort());
  const q = await stopProcesses({ pgid: s.child.pid, executionId: id });
  expect(q).toEqual({ quiescent: true, remaining: [] });
  await gone(s.setsid);
  await gone(s.orphan);
  await gone(s.child.pid);
  expect(markedMembers(id)).toEqual([]);
});

test("with no known group (never recorded, or a reused number) the marker alone finds the session's processes", async () => {
  const id = brand<ExecutionId>(crypto.randomUUID());
  const s = await sessionWithEscapees(id);
  expect((await stopProcesses({ pgid: null, executionId: id })).quiescent).toBe(true);
  await gone(s.setsid);
  await gone(s.orphan);
});

test("negative control: another session's marker, and an id that merely starts with ours, are never signalled", async () => {
  const id = brand<ExecutionId>(crypto.randomUUID());
  const other = sleeperWith(crypto.randomUUID());
  const longer = sleeperWith(`${id}x`);
  const ours = sleeperWith(id);
  expect(markedMembers(id)).toEqual([ours]); // exact match only
  expect((await stopProcesses({ pgid: null, executionId: id })).quiescent).toBe(true);
  await gone(ours);
  expect(alive(other)).toBe(true);
  expect(alive(longer)).toBe(true);
});

test("a process that cannot be killed is reported, not quiescent, within the bound", async () => {
  const id = brand<ExecutionId>(crypto.randomUUID());
  const stubborn = sleeperWith(id);
  const q = await stopProcesses({ pgid: null, executionId: id }, { timeoutMs: 50, killPid: () => {} });
  expect(q).toEqual({ quiescent: false, remaining: [stubborn] });
});

test("a refused group (init's, ours) is refused before anything is signalled", async () => {
  await expect(stopProcesses({ pgid: 1, executionId: brand("x") })).rejects.toThrow(/refusing/u);
  await expect(
    stopProcesses({ pgid: must(readProcStat(process.pid), "readProcStat(process.pid)").pgrp, executionId: brand("x") }),
  ).rejects.toThrow(/refusing/u);
  expect(markedMembers(brand("x"))).toEqual([]); // the listing never contains pid 1 or this process
});
