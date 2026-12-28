import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interruptible, run, withRepoLock } from "../src/index.ts";

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return !readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
  } catch {
    return false;
  }
};

test("an interrupted command ends with everything it has started, also what ignores SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exec-test-"));
  try {
    const abort = new AbortController();
    const script = "(trap '' TERM; echo $BASHPID > child; while :; do sleep 0.1; done) & wait";
    const running = interruptible(abort.signal, () => run(["bash", "-c", script], dir));
    const child = join(dir, "child");
    while (!existsSync(child) || !readFileSync(child, "utf8").trim()) await Bun.sleep(10);
    abort.abort(new Error("enough"));
    await expect(running).rejects.toThrow("enough");
    const pid = Number(readFileSync(child, "utf8"));
    for (const end = Date.now() + 2000; isAlive(pid) && Date.now() < end;) await Bun.sleep(10);
    expect(isAlive(pid)).toBe(false);
    await expect(interruptible(abort.signal, () => run(["touch", "late"], dir))).rejects.toThrow("enough");
    expect(await Bun.file(join(dir, "late")).exists()).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("who gives up waiting for a repository lock leaves it to the next, and never to two at once", async () => {
  const { promise: held, resolve: release } = Promise.withResolvers<null>();
  const { promise: entered, resolve: enter } = Promise.withResolvers<null>();
  const order: string[] = [];
  const first = withRepoLock(tmpdir(), async () => {
    enter(null);
    await held;
    order.push("first");
  });
  await entered;
  const abort = new AbortController();
  const second = interruptible(abort.signal, () => withRepoLock(tmpdir(), async () => void order.push("second")));
  await Bun.sleep(100);
  abort.abort(new Error("enough"));
  await expect(second).rejects.toThrow("enough");
  const third = withRepoLock(tmpdir(), async () => void order.push("third"));
  await Bun.sleep(100);
  expect(order).toEqual([]);
  release(null);
  await Promise.all([first, third]);
  expect(order).toEqual(["first", "third"]);
});
