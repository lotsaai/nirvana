import { PinnedProcess } from "@openclaw/proc-safe/windows-job";
import { expect, test } from "bun:test";
import { findMarked, isMarked } from "../src/marked.ts";

test("the marker scan finds a live child but not the same child after it exits", async () => {
  const name = "NIRVANA_EXECUTION_ID";
  const value = crypto.randomUUID();
  const child = Bun.spawn([process.execPath, "-e", "console.log('ready'); process.stdin.resume()"], {
    env: { ...process.env, [name]: value },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "inherit",
  });
  try {
    // On Windows a retained handle keeps the PID queryable after its memory is gone.
    using pin = process.platform === "win32" ? PinnedProcess.open(child.pid, { access: "lifetime-owner" }) : null;
    if (process.platform === "win32" && !pin) throw new Error("could not pin the marker test child");
    await child.stdout.getReader().read();
    expect(await findMarked(name, value)).toContain(child.pid);
    child.stdin.end();
    expect(await child.exited).toBe(0);
    if (pin) expect(pin.identity.exited).toBe(true);
    expect(await findMarked(name, value)).not.toContain(child.pid);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await child.exited;
  }
});

test("a process that ends while it is looked at does not fail the look", async () => {
  for (let round = 0; round < 200; round += 1) {
    const child = Bun.spawn([process.execPath, "--version"], { stdio: ["ignore", "ignore", "ignore"] });
    expect(isMarked(child.pid, "NIRVANA_EXECUTION_ID", "none")).toBe(false);
    await child.exited;
    expect(isMarked(child.pid, "NIRVANA_EXECUTION_ID", "none")).toBe(false);
  }
}, 30_000);
