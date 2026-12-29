import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { interruptible } from "../src/exec.ts";
import { type OnLockWait, withHubLock } from "../src/lock.ts";
import { withRepoLock } from "../src/repo-lock.ts";

const STALE_MS = 60_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "lock-test-"));
  dirs.push(dir);
  return dir;
};

type Lock = (place: string, fn: () => Promise<void>, onWait?: OnLockWait) => Promise<void>;
const locks: readonly (readonly [string, Lock])[] = [
  ["a repository", (place, fn, onWait) => withRepoLock(place, fn, undefined, onWait)],
  ["a hub", (place, fn, onWait) => withHubLock(join(place, "hub"), STALE_MS, fn, onWait)],
];

describe.each(locks)("the lock of %s", (_name, lock) => {
  /** Holds the lock from when it has it until `release`. */
  async function hold(place: string, order: string[]) {
    const [entered, released] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
    const holder = lock(place, async () => {
      entered.resolve(null);
      await released.promise;
      order.push("holder");
    });
    await entered.promise;
    return { holder, release: () => released.resolve(null) };
  }
  /** Asks for the lock, and resolves when it has to wait. Counts how often it was told so. */
  async function queue(place: string, order: string[], name: string) {
    const waiting = Promise.withResolvers<null>();
    const notices = { count: 0 };
    const outcome = lock(
      place,
      async () => void order.push(name),
      () => {
        notices.count += 1;
        waiting.resolve(null);
      },
    );
    await waiting.promise;
    return { outcome, notices };
  }

  test("is had without a notice when it is free, also after someone else", async () => {
    const place = scratch();
    const notices: string[] = [];
    for (let time = 0; time < 3; time += 1)
      await lock(
        place,
        async () => {},
        (name) => void notices.push(name),
      );
    expect(notices).toEqual([]);
  });

  test("tells each one that waits once, and goes to them in order", async () => {
    const [place, order]: [string, string[]] = [scratch(), []];
    const { holder, release } = await hold(place, order);
    const waiting = [];
    for (const name of ["one", "two", "three"]) waiting.push(await queue(place, order, name));
    expect(order).toEqual([]);
    release();
    await Promise.all([holder, ...waiting.map(({ outcome }) => outcome)]);
    expect(order).toEqual(["holder", "one", "two", "three"]);
    expect(waiting.map(({ notices }) => notices.count)).toEqual([1, 1, 1]);
  });

  test("is not lost with one whose notice throws", async () => {
    const [place, order]: [string, string[]] = [scratch(), []];
    const { holder, release } = await hold(place, order);
    const before = await queue(place, order, "before");
    const failed = lock(
      place,
      async () => void order.push("failed"),
      () => {
        throw new Error("no notice, please");
      },
    );
    await expect(failed).rejects.toThrow("no notice, please");
    const after = await queue(place, order, "after");
    expect(order).toEqual([]);
    release();
    await Promise.all([holder, before.outcome, after.outcome]);
    expect(order).toEqual(["holder", "before", "after"]);
  });
});

test("a repository lock tells an interrupted one that it waits, and passes it over", async () => {
  const place = scratch();
  const order: string[] = [];
  const [entered, released, waiting] = [Promise.withResolvers<null>(), Promise.withResolvers<null>(), Promise.withResolvers<string>()];
  const holder = withRepoLock(place, async () => {
    entered.resolve(null);
    await released.promise;
  });
  await entered.promise;
  const abort = new AbortController();
  const given = interruptible(abort.signal, () => withRepoLock(place, async () => void order.push("given up"), undefined, waiting.resolve));
  expect(await waiting.promise).toBe(place);
  abort.abort(new Error("enough"));
  await expect(given).rejects.toThrow("enough");
  released.resolve(null);
  await holder;
  await withRepoLock(place, async () => void order.push("next"));
  expect(order).toEqual(["next"]);
});

test("a lock of another process is told of once, however often it is tried, and is left as it is when the notice throws", async () => {
  const hub = join(scratch(), "hub");
  mkdirSync(`${hub}.lock`);
  const fail = () => {
    throw new Error("no notice, please");
  };
  await expect(withHubLock(hub, STALE_MS, async () => {}, fail)).rejects.toThrow("no notice, please");
  expect(existsSync(`${hub}.lock`)).toBe(true);

  // The holder stops refreshing the lock while the waiter is subscribed.
  const notices: string[] = [];
  await withHubLock(
    hub,
    STALE_MS,
    async () => {},
    (lock) => {
      notices.push(lock);
      utimesSync(lock, 0, 0);
    },
  );
  expect(notices).toEqual([`${hub}.lock`]);
  expect(existsSync(`${hub}.lock`)).toBe(false);
});
