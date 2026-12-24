import { expect, test } from "bun:test";
import { request } from "./calls.ts";

const retry = { retries: 2, retryDelay: 0.01 };
const answers = (...statuses: number[]) => {
  let calls = 0;
  const send = async () => {
    const status = statuses[Math.min(calls++, statuses.length - 1)] ?? 200;
    return status === 200 ? { data: "yes", error: null } : { data: null, error: { status, value: "error" } };
  };
  return { send, calls: () => calls };
};

test("only the listed statuses are retried, and any other is an unanswered call, not an exception", async () => {
  const recovers = answers(503, 429, 200);
  expect(await request(recovers.send, retry)).toEqual({ kind: "ok", data: "yes" });
  const down = answers(503);
  expect(await request(down.send, retry)).toEqual({ kind: "unanswered" });
  expect(down.calls()).toBe(3);
  for (const status of [401, 413, 522]) {
    const other = answers(status);
    expect(await request(other.send, retry)).toEqual({ kind: "unanswered", status });
    expect(other.calls()).toBe(1);
  }
});

test("a report is not retried once the worker is disconnected", async () => {
  const down = answers(503);
  expect(await request(down.send, retry, { wanted: () => false })).toEqual({ kind: "unanswered" });
  expect(down.calls()).toBe(1);
});

test("a refusal is recognised only by its known reasons", async () => {
  const answer = (value: object) => request(async () => ({ data: null, error: { status: 409, value } }), retry);
  expect(await answer({ refusal: "stale_lease", detail: "d" })).toEqual({ kind: "refused", refusal: "stale_lease", detail: "d" });
  expect(await answer({ refusal: "no_such_reason" })).toEqual({ kind: "unanswered", status: 409 });
});
