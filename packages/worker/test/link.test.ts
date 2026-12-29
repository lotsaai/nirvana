import { expect, test } from "bun:test";
import { createControlLink, type SocketEvents, type Time } from "../src/index.ts";

function start(controlUrl = "https://control.test/x") {
  let now = 0;
  let timers: { readonly at: number; readonly action: () => void }[] = [];
  const time: Time = {
    now: () => new Date(now),
    after(seconds, action) {
      const timer = { at: now + seconds * 1000, action };
      timers.push(timer);
      return () => void (timers = timers.filter((other) => other !== timer));
    },
  };
  /** Each timer runs at its own time. */
  const pass = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      const [next] = timers.filter(({ at }) => at <= end).toSorted((a, b) => a.at - b.at);
      if (!next) break;
      timers = timers.filter((other) => other !== next);
      now = next.at;
      next.action();
    }
    now = end;
  };
  const seen: { events: SocketEvents | null; address: string[]; did: string[] } = { events: null, address: [], did: [] };
  const link = createControlLink(
    { controlUrl, timeout: 100, pingInterval: 1000, pongTimeout: 300 },
    {
      time,
      open(url, token, events) {
        Object.assign(seen, { events, address: [url, token] });
        return {
          send: (text) => void seen.did.push(text),
          ping: () => void seen.did.push("ping"),
          terminate: () => void seen.did.push("end"),
        };
      },
    },
  );
  const connecting = link.connect("token");
  const { events } = seen;
  if (!events) throw new Error("expected a socket");
  return { seen, events, connecting, pass, pending: () => timers.length };
}

test.each([
  ["https://control.test/x", "wss://control.test/rpc"],
  ["http://control.test:1", "ws://control.test:1/rpc"],
])("%s is connected to at %s, with the token", async (controlUrl, url) => {
  const { seen, events, connecting } = start(controlUrl);
  events.opened();
  (await connecting).send("text");
  expect([seen.address, seen.did]).toEqual([[url, "token"], ["text"]]);
});

test("pongs keep a connection, and one that is missing ends it", async () => {
  const { seen, events, connecting, pass, pending } = start();
  events.opened();
  const { incoming } = await connecting;
  pass(1000);
  for (let time = 0; time < 3; time += 1) {
    pass(299);
    events.ponged();
    pass(701);
  }
  pass(299);
  expect(seen.did).toEqual(["ping", "ping", "ping", "ping"]);
  pass(1);
  expect(seen.did.at(-1)).toBe("end");
  await expect(Array.fromAsync(incoming)).rejects.toThrow("no pong within 300 ms");
  expect(pending()).toBe(0);
});

test("a socket that does not open in time is given up", async () => {
  const { seen, connecting, pass, pending } = start();
  pass(100);
  await expect(connecting).rejects.toThrow("no connection within 100 ms");
  expect([seen.did, pending()]).toEqual([["end"], 0]);
});

test("frames arrive in order until the socket closes, and one that is not text is empty", async () => {
  const { events, connecting, pending } = start();
  events.opened();
  const { incoming } = await connecting;
  events.received("one");
  events.received(null);
  events.received("two");
  const frames = incoming[Symbol.asyncIterator]();
  expect(await frames.next()).toMatchObject({ value: "one" });
  expect(await frames.next()).toMatchObject({ value: "" });
  expect(await frames.next()).toMatchObject({ value: "two" });
  events.closed("4001 superseded");
  events.received("late");
  await expect(frames.next()).rejects.toThrow("4001 superseded");
  expect(pending()).toBe(0);
});

test("the caller closes the stream and cancels an outstanding pong deadline", async () => {
  const { events, connecting, seen, pass, pending } = start();
  events.opened();
  const connection = await connecting;
  pass(1000);
  connection.close();
  events.closed("late close");
  await expect(connection.incoming[Symbol.asyncIterator]().next()).rejects.toThrow("closed by the worker");
  expect(seen.did).toEqual(["ping", "end"]);
  expect(pending()).toBe(0);
});

test("a close before opening rejects the connection without leaving timers", async () => {
  const { events, connecting, seen, pending } = start();
  events.closed("401 unauthorized");
  events.opened();
  await expect(connecting).rejects.toThrow("401 unauthorized");
  expect(seen.did).toEqual(["end"]);
  expect(pending()).toBe(0);
});
