import { expect, test } from "bun:test";
import { Cleanup, rejection } from "./helpers.ts";

test("everything is undone once, the last first, whatever fails, and every failure is reported", async () => {
  const cleanup = new Cleanup();
  const undone: string[] = [];
  const undo = (name: string, error?: Error) => () => {
    undone.push(name);
    if (error) throw error;
  };
  cleanup.defer(undo("first", new Error("one")));
  cleanup.defer(undo("second"));
  cleanup.defer(() => {
    undone.push("third");
    cleanup.defer(undo("added by the third"));
  });
  cleanup.defer(undo("fourth", new Error("two")));
  expect((await rejection(cleanup.finish())).message).toBe("two; one");
  expect(undone).toEqual(["fourth", "third", "added by the third", "second", "first"]);
  expect(await cleanup.drain()).toEqual([]);
  expect(undone).toHaveLength(5);
});

test("a cleanup that starts during another one waits for it, and learns of its failures", async () => {
  const cleanup = new Cleanup();
  const undone: string[] = [];
  const gate = Promise.withResolvers<null>();
  cleanup.defer(() => void undone.push("first"));
  cleanup.defer(async () => {
    await gate.promise;
    undone.push("second");
    throw new Error("left over");
  });
  const interrupted = cleanup.drain();
  const finished = rejection(cleanup.finish());
  expect(undone).toEqual([]);
  gate.resolve(null);
  expect((await finished).message).toBe("left over");
  expect((await interrupted).map(({ message }) => message)).toEqual(["left over"]);
  expect(undone).toEqual(["second", "first"]);
});
