import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Evidence } from "../src/evidence.ts";
import { scratchEvidence, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const read = (evidence: Evidence, name: string) => readFileSync(join(evidence.dir, name), "utf8");
const trace = (evidence: Evidence, frame: string) =>
  evidence.trace({ direction: "received", connection: "admin", transport: "http", frame });

test("a trace line has the time, the direction, the connection, the transport and the frame", () => {
  const evidence = scratchEvidence(defer);
  trace(evidence, '{"jsonrpc":"2.0","id":1,"result":{}}');
  trace(evidence, "second");

  const [first = "", second = "", end] = read(evidence, "rpc-trace.jsonl").split("\n");
  expect(JSON.parse(first)).toEqual({
    time: expect.stringMatching(/^\d{4}-.*Z$/u),
    direction: "received",
    connection: "admin",
    transport: "http",
    frame: '{"jsonrpc":"2.0","id":1,"result":{}}',
  });
  expect(JSON.parse(second)).toMatchObject({ frame: "second" });
  expect(end).toBe("");
});

test.each([
  ["a bearer token", "Authorization: Bearer hidden-value, next"],
  ["the token of worker_add", '{"result":{"host":"h","token":"hidden-value"}}'],
  ["a token with separators", '{"token":"hidden-value, and } hidden-value"}'],
  ["a token in JSON that is cut off", '{"result":{"token":"hidden-value'],
  ["a token in text that is not JSON", "{token: hidden-value}"],
  ["a signed URL", '{"url":"https://store.test/c/1?X-Amz-Expires=9&X-Amz-Signature=hidden-value","expires_at":"x"}'],
  ["a signed URL in JSON that is cut off", '{"url":"http://127.0.0.1:1/c/1?a=1&X-Amz-Signature=hidden-value'],
  ["a signed URL with an escaped ampersand", '{"url":"https://store.test/c?a=1\\u0026X-Amz-Signature=hidden-value"}'],
  ["a signed URL with escaped slashes", '{"url":"https:\\/\\/store.test\\/c?sig=hidden-value"}'],
  ["a signature without its URL", "X-Amz-Signature=hidden-value&x=1"],
])("%s is not written", (_name, frame) => {
  const evidence = scratchEvidence(defer);
  trace(evidence, frame);
  evidence.appendText("daemon.log", frame);
  for (const file of ["rpc-trace.jsonl", "daemon.log"]) {
    expect(read(evidence, file)).toContain("[redacted]");
    expect(read(evidence, file)).not.toContain("hidden-value");
  }
});

test("a known secret is not written, wherever it occurs", () => {
  const evidence = scratchEvidence(defer);
  evidence.addSecret("s3cr3t");
  trace(evidence, '{"error":{"message":"no worker for s3cr3t"}}');
  expect(read(evidence, "rpc-trace.jsonl")).toContain("no worker for [redacted]");
});

test("what is not a secret is kept", () => {
  const evidence = scratchEvidence(defer);
  const text = '{"usage":{"input_tokens":12,"output_tokens":3},"url":"https://forge.test/pulls/1"}';
  evidence.appendText("a.log", text);
  expect(read(evidence, "a.log")).toBe(text);
});

test("binary files are stored to the byte, also in folders", () => {
  const evidence = scratchEvidence(defer);
  const bytes = new Uint8Array([0, 255, 10, 128]);
  evidence.writeBinary("checkpoints/one.tar.zst", bytes);
  expect(new Uint8Array(readFileSync(join(evidence.dir, "checkpoints/one.tar.zst")))).toEqual(bytes);
});

test("a name or a run id cannot leave the evidence folder", () => {
  const evidence = scratchEvidence(defer);
  expect(() => evidence.appendText("../out.log", "x")).toThrow("not a file name");
  expect(() => evidence.writeBinary("/etc/out", new Uint8Array())).toThrow("not a file name");
  expect(() => new Evidence("../other")).toThrow("run id");
});
