import { expect, test } from "bun:test";
import { descendantsOf, isRunning, killTree } from "../src/index.ts";

const STAY = "console.log(process.pid); setInterval(() => {}, 1000)";

test("a process is killed with everything below it, and with nothing beside it", async () => {
  const middle = `Bun.spawn([process.execPath, "-e", ${JSON.stringify(STAY)}], { stdio: ["ignore", "inherit", "ignore"] }); setInterval(() => {}, 1000)`;
  const root = `Bun.spawn([process.execPath, "-e", ${JSON.stringify(middle)}], { stdio: ["ignore", "inherit", "ignore"] }); setInterval(() => {}, 1000)`;
  const child = Bun.spawn([process.execPath, "-e", root], { stdout: "pipe" });
  const beside = Bun.spawn([process.execPath, "-e", STAY], { stdout: "ignore" });
  try {
    const { value } = await child.stdout.getReader().read();
    const lowest = Number(new TextDecoder().decode(value));
    const below = await descendantsOf(child.pid);
    expect(below).toHaveLength(2);
    expect(below).toContain(lowest);

    await killTree(child.pid);
    await child.exited;
    while (below.some(isRunning)) await Bun.sleep(5);
    expect(isRunning(beside.pid)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    beside.kill("SIGKILL");
  }
});
