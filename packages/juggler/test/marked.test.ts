import { expect, test } from "bun:test";
import { isMarked } from "../src/marked.ts";

test("a process that ends while it is looked at does not fail the look", async () => {
  for (let round = 0; round < 200; round += 1) {
    const child = Bun.spawn([process.execPath, "--version"], { stdio: ["ignore", "ignore", "ignore"] });
    while (child.exitCode === null) {
      expect(isMarked(child.pid, "NIRVANA_EXECUTION_ID", "none")).toBe(false);
      // Lets the exit be noticed.
      await Bun.sleep(0);
    }
  }
}, 30_000);
