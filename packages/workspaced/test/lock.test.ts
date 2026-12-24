import { must } from "../src/lib/must.ts";
import { afterEach, setDefaultTimeout, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { alive, gone } from "./utils.ts";

// These tests start many processes; the default 5 s bound is arbitrary under load (they wait on observed state).
setDefaultTimeout(60_000);

// Finding 2: the data-dir lock is an flock held for the daemon's lifetime: exactly one winner among racers, including
// racers that find a stale lock file, and the OS releases it when the winner dies.

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const f of cleanup.splice(0).reverse()) await f();
});
const SCRIPT = join(import.meta.dir, "lock-child.ts");

function racer(dir: string, extra: string[] = []) {
  const p = Bun.spawn([process.execPath, SCRIPT, dir, ...extra], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  cleanup.push(() => p.kill("SIGKILL"));
  const lines: string[] = [];
  const done = (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const chunk of p.stdout) {
      buf += dec.decode(chunk);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        lines.push(buf.slice(0, i));
        buf = buf.slice(i + 1);
      }
    }
  })();
  return {
    p,
    lines,
    done,
    verdict: async () => {
      await until(() => lines.includes("WON") || lines.includes("LOST"));
      return lines.includes("WON") ? "WON" : "LOST";
    },
  };
}
const until = async (fn: () => boolean) => {
  for (const end = Date.now() + 15_000; !fn();) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(5);
  }
};

test("racers against a stale lock file: exactly one wins, every round", async () => {
  for (let round = 0; round < 5; round++) {
    const dir = mkdtempSync(join(tmpdir(), "nirvana-lock-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    // a lock file left by a daemon that is long dead (both the old pid file and the lock file)
    writeFileSync(join(dir, "daemon.pid"), JSON.stringify({ pid: 2_000_000_000, pid_start: 1 }));
    writeFileSync(join(dir, "daemon.lock"), JSON.stringify({ pid: 2_000_000_000, pid_start: 1 }));
    const racers = Array.from({ length: 12 }, () => racer(dir));
    const verdicts = await Promise.all(racers.map((r) => r.verdict()));
    expect(verdicts.filter((v) => v === "WON")).toHaveLength(1);
    for (const r of racers) r.p.kill("SIGKILL");
    await Promise.all(racers.map((r) => r.p.exited));
  }
});

test("after the winner is SIGKILLed a new daemon acquires the lock, even while the dead daemon's child still lives (it does not inherit the lock)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-lock-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const first = racer(dir, ["--spawn-child"]);
  expect(await first.verdict()).toBe("WON");
  const childPid = Number(
    must(
      first.lines.find((l) => l.startsWith("CHILD ")),
      "value",
    ).slice(6),
  );
  cleanup.push(() => {
    try {
      process.kill(childPid, "SIGKILL"); // our own sleeper, by the pid it printed
    } catch {}
  });
  expect(await racer(dir).verdict()).toBe("LOST"); // held while the winner lives
  first.p.kill("SIGKILL");
  await first.p.exited;
  expect(alive(childPid)).toBe(true); // the child outlives its daemon, as session children do
  const second = racer(dir);
  expect(await second.verdict()).toBe("WON");
  second.p.kill("SIGKILL");
  await second.p.exited;
  process.kill(childPid, "SIGKILL");
  await gone(childPid);
});

test("the file's content is diagnostics only: a held lock whose file was overwritten (or half-written) is still held", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nirvana-lock-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const first = racer(dir);
  expect(await first.verdict()).toBe("WON");
  for (const f of readdirSync(dir).filter((n) => n.startsWith("daemon."))) writeFileSync(join(dir, f), "garbage{"); // a torn write
  expect(await racer(dir).verdict()).toBe("LOST");
  for (const f of readdirSync(dir).filter((n) => n.startsWith("daemon.")))
    writeFileSync(join(dir, f), JSON.stringify({ pid: 2_000_000_000, pid_start: 1 }));
  expect(await racer(dir).verdict()).toBe("LOST");
});
