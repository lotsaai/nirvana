import { expect, test } from "bun:test";
import { descendantsOf, isRunning, killTree } from "../src/index.ts";

const STAY = "console.log(process.pid); process.stdin.resume()";

test("a process is killed with everything below it, and with nothing beside it", async () => {
  const middle = `await Bun.spawn([process.execPath, "-e", ${JSON.stringify(STAY)}], { stdio: ["inherit", "inherit", "ignore"] }).exited`;
  const root = `await Bun.spawn([process.execPath, "-e", ${JSON.stringify(middle)}], { stdio: ["inherit", "inherit", "ignore"] }).exited`;
  const child = Bun.spawn([process.execPath, "-e", root], { stdin: "pipe", stdout: "pipe" });
  const beside = Bun.spawn([process.execPath, "-e", STAY], { stdin: "pipe", stdout: "ignore" });
  try {
    const output = child.stdout.getReader();
    const { value } = await output.read();
    const lowest = Number(new TextDecoder().decode(value));
    const below = await descendantsOf(child.pid);
    expect(below).toHaveLength(2);
    expect(below).toContain(lowest);

    await killTree(child.pid);
    await child.exited;
    // Each of them holds the pipe for as long as it lives.
    while (!(await output.read()).done);
    expect(isRunning(beside.pid)).toBe(true);
  } finally {
    child.kill("SIGKILL");
    beside.kill("SIGKILL");
  }
});
