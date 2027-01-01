import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRunning } from "@nirvana/juggler";
import { interruptible, run, withRepoLock } from "../src/index.ts";

test("an interrupted command ends with everything it has started, also what ignores SIGTERM", async () => {
  const dir = mkdtempSync(join(tmpdir(), "exec-test-"));
  const started = Promise.withResolvers<number>();
  let reported = "";
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: (_socket, bytes) => {
        reported += bytes.toString();
      },
      end: () => {
        started.resolve(Number(reported));
      },
    },
  });
  const abort = new AbortController();
  const deaf = `
    process.on("SIGTERM", () => {});
    require("node:net").connect(${server.port}, "127.0.0.1").end(String(process.pid));
    require("node:fs").watch(".", () => {});
  `;
  const parent = "await Bun.spawn([process.execPath, '-e', process.argv[1]], { stderr: 'inherit' }).exited";
  const running = interruptible(abort.signal, () => run([process.execPath, "-e", parent, deaf], dir));
  try {
    const pid = await Promise.race([
      started.promise,
      running.then(({ code, stderr }) => {
        throw new Error(`command exited before its child connected (exit ${code}): ${stderr}`);
      }),
    ]);
    expect(isRunning(pid)).toBe(true);
    abort.abort(new Error("enough"));
    await expect(running).rejects.toThrow("enough");
    expect(isRunning(pid)).toBe(false);
    await expect(interruptible(abort.signal, () => run([process.execPath, "-e", 'await Bun.write("late", "")'], dir))).rejects.toThrow(
      "enough",
    );
    expect(await Bun.file(join(dir, "late")).exists()).toBe(false);
  } finally {
    abort.abort();
    await Promise.allSettled([running]);
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 10_000);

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
  /** Asks for the lock, and tells when it has to wait for it. */
  const ask = (name: string, signal: AbortSignal) => {
    const { promise: waits, resolve } = Promise.withResolvers<string>();
    const outcome = interruptible(signal, () => withRepoLock(tmpdir(), async () => void order.push(name), undefined, resolve));
    return { waits, outcome };
  };
  const abort = new AbortController();
  const second = ask("second", abort.signal);
  await second.waits;
  abort.abort(new Error("enough"));
  await expect(second.outcome).rejects.toThrow("enough");
  const third = ask("third", new AbortController().signal);
  await third.waits;
  expect(order).toEqual([]);
  release(null);
  await Promise.all([first, third.outcome]);
  expect(order).toEqual(["first", "third"]);
});
