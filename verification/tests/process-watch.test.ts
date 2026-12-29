import { expect, test } from "bun:test";
import { join } from "node:path";
import { ProcessWatch } from "../src/process-watch.ts";
import { useCleanup } from "./helpers.ts";
import { until } from "./layer2-helpers.ts";

const defer = useCleanup();
const PROGRAM = join(import.meta.dir, "../src/left-behind.ts");

async function startWatched() {
  const watch = new ProcessWatch();
  defer(() => watch.stop());
  const child = Bun.spawn([process.execPath, PROGRAM, String(watch.port)], { stdio: ["ignore", "ignore", "ignore"] });
  defer(() => child.kill("SIGKILL"));
  const watched = await until("the announcement", () => watch.processes[0] ?? null);
  return { watch, child, watched };
}

test("a process counts as alive until it ends, whatever ends it", async () => {
  const { watch, child, watched } = await startWatched();
  expect(await Promise.all([watched.isAlive(), watched.isAlive(), watch.alive()])).toEqual([true, true, [watched]]);
  child.kill("SIGKILL");
  await child.exited;
  expect(await watched.isAlive()).toBe(false);
  expect(await watch.alive()).toEqual([]);
  expect(watch.processes).toEqual([watched]);
});

test("a process that does not answer is not taken for one that has ended", async () => {
  const { child, watched } = await startWatched();
  child.kill("SIGSTOP");
  expect(await watched.isAlive(200)).toBe(true);
});

test("a process ends when the harness asks for it, and when the harness has gone", async () => {
  const [asked, abandoned] = [await startWatched(), await startWatched()];
  await asked.watched.end();
  await asked.child.exited;
  abandoned.watch.stop();
  await abandoned.child.exited;
  expect([asked.child.exitCode, abandoned.child.exitCode]).toEqual([1, 1]);
});
