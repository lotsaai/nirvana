import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { liveGroupMembers, quiesceGroup } from "./quiesce.ts";
import { must, until } from "../../../test/helpers.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.startsWith("Z") === false;
  } catch {
    return false;
  }
};
const state = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]?.split(" ")[0];
  } catch {
    return "gone";
  }
};

/** A group leader that exits at once, leaving a grandchild running in the same group. Returns pgid and grandchild pid. */
async function leaderGoneGrandchildAlive() {
  const p = Bun.spawn(["sh", "-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { detached: true, stdout: "pipe" });
  const grandchild = Number((await new Response(p.stdout).text()).trim());
  await p.exited; // leader reaped
  return { pgid: p.pid, grandchild };
}

describe("process-group quiescence", () => {
  test("leader gone and a grandchild alive is not quiescent; SIGKILL then quiesces", async () => {
    const { pgid, grandchild } = await leaderGoneGrandchildAlive();
    expect(liveGroupMembers(pgid)).toEqual([grandchild]);
    const r = await quiesceGroup(pgid);
    expect(r).toEqual({ quiescent: true, remaining: [] });
    await until(() => !alive(grandchild), "grandchild to be reaped");
    expect(liveGroupMembers(pgid)).toEqual([]);
  });

  test("the scan alone reports the group alive until it is killed", async () => {
    const { pgid, grandchild } = await leaderGoneGrandchildAlive();
    try {
      // no kill: the injected seam does nothing, so the group stays alive and the bound is reported, not thrown
      const r = await quiesceGroup(pgid, { timeoutMs: 50, kill: () => {} });
      expect(r.quiescent).toBe(false);
      expect(r.remaining).toEqual([grandchild]);
    } finally {
      process.kill(-pgid, "SIGKILL");
    }
  });

  test("a group whose only member is a zombie is quiescent", async () => {
    // The parent shell never waits, so the exited group leader stays a zombie until the shell is killed.
    const parent = Bun.spawn(["sh", "-c", "setsid true & echo $!; exec sleep 60"], { stdout: "pipe" });
    const reader = parent.stdout.getReader();
    const zpid = Number(new TextDecoder().decode((await reader.read()).value).trim());
    try {
      await until(() => state(zpid) === "Z", "the group leader to become a zombie");
      // kill(-pgid, 0) would call this group alive; the /proc scan correctly does not
      expect(() => process.kill(-zpid, 0)).not.toThrow();
      expect(liveGroupMembers(zpid)).toEqual([]);
      expect(await quiesceGroup(zpid)).toEqual({ quiescent: true, remaining: [] });
    } finally {
      parent.kill("SIGKILL");
    }
  });

  test("an empty group is tolerated (ESRCH)", async () => {
    const p = Bun.spawn(["true"], { detached: true });
    await p.exited;
    expect(await quiesceGroup(p.pid)).toEqual({ quiescent: true, remaining: [] });
  });

  test("refuses pgids that would signal everything, init, or this process's own group", async () => {
    for (const bad of [0, 1, -1, 1.5, NaN]) await expect(quiesceGroup(bad)).rejects.toThrow(/refusing/u);
    const own = Number(must(readFileSync("/proc/self/stat", "utf8").split(") ")[1], "text after comm").split(" ")[2]);
    await expect(quiesceGroup(own)).rejects.toThrow(/own process group/u);
  });

  test("members that parse oddly (command name with spaces and parentheses) are still found", async () => {
    // comm comes from the executable's file name, so run a program that just waits through a symlink with an awkward name (bun itself: it does not dispatch on argv[0], unlike multicall coreutils)
    const dir = await mkdtemp(join(tmpdir(), "nirvana-comm-"));
    const exe = join(dir, "we ird) (name");
    await symlink(process.execPath, exe);
    const p = Bun.spawn([exe, "-e", "setTimeout(() => {}, 60_000)"], { detached: true });
    try {
      await until(() => liveGroupMembers(p.pid).includes(p.pid), "the process to show in its group");
      expect(readFileSync(`/proc/${p.pid}/stat`, "utf8")).toContain("(we ird) (name)");
    } finally {
      process.kill(-p.pid, "SIGKILL");
      await p.exited;
      await rm(dir, { recursive: true, force: true });
    }
  });
});
