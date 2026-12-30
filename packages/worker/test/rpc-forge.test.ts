import { expect, test } from "bun:test";
import { branchName, pullRequestUrl, repositoryUrl } from "@nirvana/wire";
import { createRpcForge } from "../src/index.ts";

const REQUEST = {
  repo: repositoryUrl("https://forge.test/r.git"),
  branch: branchName("b"),
  base: branchName("main"),
  title: "T",
  body: "B",
  draft: false,
};
const PR = {
  url: pullRequestUrl("https://forge.test/1"),
  open: true,
  draft: false,
  body: "B",
  is_from_fork: false,
  branch: "b",
  base: "main",
  commit: "a".repeat(40),
};
const answering = (answer: object) => {
  const methods: string[] = [];
  const forge = createRpcForge(async (body) => {
    const { id, method } = JSON.parse(body);
    methods.push(method);
    return JSON.stringify({ jsonrpc: "2.0", id, ...answer });
  });
  return { forge, methods };
};
const signal = new AbortController().signal;

test("a created pull request is returned, and one that is open already is a refusal", async () => {
  const created = answering({ result: { pr: PR } });
  expect<object>(await created.forge.create(REQUEST, signal)).toEqual({ kind: "created", pr: PR });
  expect(created.methods).toEqual(["forge_create_pr"]);
  const { forge } = answering({ error: { code: -32020, message: "already_open", data: { reason: "already_open" } } });
  expect(await forge.create(REQUEST, signal)).toEqual({ kind: "refused", reason: "already_open" });
});

test("any other refusal fails the call", async () => {
  const { forge } = answering({ error: { code: -32603, message: "transient_error", data: { reason: "transient_error" } } });
  await expect(forge.create(REQUEST, signal)).rejects.toThrow();
  await expect(forge.read({ repo: REQUEST.repo, url: PR.url }, signal)).rejects.toThrow();
});

test("find, read and update send the exact PR selectors and return the forge receipt", async () => {
  const calls: object[] = [];
  const forge = createRpcForge(async (body) => {
    const { id, method, params } = JSON.parse(body);
    calls.push({ method, params });
    return JSON.stringify({ jsonrpc: "2.0", id, result: { pr: method === "forge_update_pr" ? { ...PR, draft: true } : PR } });
  });
  const query = { repo: REQUEST.repo, branch: REQUEST.branch };
  const update = { url: PR.url, draft: true };
  expect<object | null>(await forge.find({ ...query, base: REQUEST.base }, signal)).toEqual(PR);
  expect<object>(await forge.read({ repo: REQUEST.repo, url: PR.url }, signal)).toEqual(PR);
  expect<object>(await forge.update(update, signal)).toEqual({ ...PR, draft: true });
  expect(calls).toEqual([
    { method: "forge_find_pr", params: query },
    { method: "forge_read_pr", params: { url: PR.url } },
    { method: "forge_update_pr", params: update },
  ]);
  expect(await answering({ result: { pr: null } }).forge.find(query, signal)).toBeNull();
});

test("cancelling a pending forge read interrupts the transport", async () => {
  const abort = new AbortController();
  const started = Promise.withResolvers<null>();
  const forge = createRpcForge(
    (_body, active) =>
      new Promise<string>((_resolve, reject) => {
        active.addEventListener("abort", () => reject(active.reason), { once: true });
        started.resolve(null);
      }),
  );
  const read = forge.read({ repo: REQUEST.repo, url: PR.url }, abort.signal);
  await started.promise;
  abort.abort(new Error("lease lost"));
  await expect(read).rejects.toThrow("lease lost");
});
