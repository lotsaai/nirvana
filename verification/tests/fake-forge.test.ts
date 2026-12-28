import { expect, test } from "bun:test";
import { branchName, commitId, createWireClient, pullRequestUrl } from "@nirvana/wire";
import type { CommitId, ForgeFault, ForgeMethod } from "@nirvana/wire";
import { FakeForge, type FakeForgeOptions } from "../src/fake-forge.ts";
import { BRANCH, COMMIT, OTHER_COMMIT, rejection, REPO, scratchEvidence, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const MAIN = branchName("main");
const CREATE = { repo: REPO, branch: BRANCH, base: MAIN, title: "T", body: "B", draft: true };
const SEED = { repo: REPO, branch: BRANCH, base: MAIN, commit: COMMIT };

function start(answer?: FakeForgeOptions["headOf"]) {
  const heads = new Map([[BRANCH, COMMIT]]);
  const headOf = answer ?? (async (_repo, branch) => heads.get(branch) ?? null);
  const forge = new FakeForge({ headOf, evidence: scratchEvidence(defer) });
  defer(() => forge.stop());
  const statuses: number[] = [];
  const client = createWireClient<ForgeMethod>(async (text) => {
    const response = await fetch(forge.url, { method: "POST", body: text });
    statuses.push(response.status);
    return response.text();
  });
  return { forge, client, heads, statuses };
}
const refusedWith = (code: number) => ({ refusal: { code } });

/** A read of an open pull request that goes on until the test says where the branch is. Later reads are not held. */
function startHeldRead() {
  const head = Promise.withResolvers<CommitId>();
  const held = [head.promise].values();
  const { forge, client } = start(async () => held.next().value ?? COMMIT);
  const url = forge.seed(SEED);
  return { forge, client, url, read: forge.pullRequest(url), answer: head.resolve };
}

test("a pull request is created, found, read and updated, and follows its branch", async () => {
  const { forge, client, heads } = start();
  expect(await client.call("forge_find_pr", { repo: REPO, branch: BRANCH })).toEqual({ pr: null });
  const { pr } = await client.call("forge_create_pr", CREATE);
  expect(pr).toEqual({
    url: pr.url,
    open: true,
    draft: true,
    branch: BRANCH,
    base: MAIN,
    commit: COMMIT,
    body: "B",
    is_from_fork: false,
  });
  heads.set(BRANCH, OTHER_COMMIT);
  expect(await client.call("forge_find_pr", { repo: REPO, branch: BRANCH })).toEqual({ pr: { ...pr, commit: OTHER_COMMIT } });
  const updated = await client.call("forge_update_pr", { url: pr.url, draft: false });
  expect(updated.pr).toEqual({ ...pr, draft: false, commit: OTHER_COMMIT });
  expect(await client.call("forge_read_pr", { url: pr.url })).toEqual(updated);
  expect(await forge.pullRequest(pr.url)).toEqual(updated.pr);
  expect(forge.calls.map(({ method }) => method)).toEqual([
    "forge_find_pr",
    "forge_create_pr",
    "forge_find_pr",
    "forge_update_pr",
    "forge_read_pr",
  ]);
  expect(forge.calls[1]).toEqual({ method: "forge_create_pr", params: CREATE });
});

test("a second open pull request of the branch is refused, until the first is closed", async () => {
  const { forge, client, statuses } = start();
  const url = forge.seed(SEED);
  expect(await rejection(client.call("forge_create_pr", CREATE))).toMatchObject(refusedWith(-32020));
  expect(statuses).toEqual([409]);
  forge.close(url);
  await client.call("forge_create_pr", CREATE);
});

test("a branch that nobody has pushed has no pull request", async () => {
  const { client, statuses } = start();
  const error = await rejection(client.call("forge_create_pr", { ...CREATE, branch: branchName("absent") }));
  // docs/design/wire-v0.md, 8.2 lets forge_create_pr be refused as already_open or transient_error only.
  expect(error).toMatchObject(refusedWith(-32603));
  expect(statuses).toEqual([500]);
});

test("an update while the head is being read is kept, and the head follows", async () => {
  const { forge, client, url, read, answer } = startHeldRead();
  await client.call("forge_update_pr", { url, body: "new", draft: true });
  answer(OTHER_COMMIT);
  expect(await read).toMatchObject({ body: "new", draft: true, open: true, commit: OTHER_COMMIT });
  expect(await forge.pullRequest(url)).toMatchObject({ body: "new", draft: true });
});

test("a head that is set while the head is being read stays", async () => {
  const { forge, url, read, answer } = startHeldRead();
  const fixed = commitId("c".repeat(40));
  forge.setHead(url, fixed);
  answer(OTHER_COMMIT);
  expect(await read).toMatchObject({ commit: fixed });
  expect(await forge.pullRequest(url)).toMatchObject({ commit: fixed });
});

test("a pull request that is closed while the head is being read keeps its last head", async () => {
  const { forge, url, read, answer } = startHeldRead();
  forge.close(url);
  answer(OTHER_COMMIT);
  expect(await read).toMatchObject({ open: false, commit: COMMIT });
  expect(await forge.pullRequest(url)).toMatchObject({ open: false, commit: COMMIT });
});

test("a pull request that is closed while it is being found is not found, unless it is altered", async () => {
  const asked = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
  const heads = asked.map(() => Promise.withResolvers<CommitId>());
  const reads = asked.map((read, index) => ({ read, head: heads[index]?.promise })).values();
  const { forge, client } = start(async () => {
    const { read, head } = reads.next().value ?? {};
    read?.resolve(undefined);
    return head ?? COMMIT;
  });
  const url = forge.seed(SEED);
  const params = { repo: REPO, branch: BRANCH };

  const found = client.call("forge_find_pr", params);
  await asked[0]?.promise;
  forge.close(url);
  heads[0]?.resolve(COMMIT);
  expect(await found).toEqual({ pr: null });

  forge.open(url);
  forge.alterNext("forge_find_pr", { body: "altered" });
  const altered = client.call("forge_find_pr", params);
  await asked[1]?.promise;
  forge.close(url);
  heads[1]?.resolve(COMMIT);
  expect(await altered).toMatchObject({ pr: { open: false, body: "altered" } });
});

test("a closed pull request is read, but not found or updated", async () => {
  const { forge, client } = start();
  const url = forge.seed(SEED);
  forge.close(url);
  expect(await client.call("forge_find_pr", { repo: REPO, branch: BRANCH })).toEqual({ pr: null });
  expect(await client.call("forge_read_pr", { url })).toMatchObject({ pr: { open: false } });
  expect(await rejection(client.call("forge_update_pr", { url, body: "x" }))).toMatchObject(refusedWith(-32021));
  forge.open(url);
  expect(await client.call("forge_update_pr", { url, body: "x" })).toMatchObject({ pr: { open: true, body: "x" } });
});

test("a fork is not found, and an unknown address is not_found", async () => {
  const { forge, client } = start();
  const fork = forge.seed({ ...SEED, commit: OTHER_COMMIT, is_from_fork: true });
  expect(await client.call("forge_find_pr", { repo: REPO, branch: BRANCH })).toEqual({ pr: null });
  expect(await client.call("forge_read_pr", { url: fork })).toMatchObject({ pr: { commit: OTHER_COMMIT } });
  const url = pullRequestUrl("https://forge.test/pulls/404");
  expect(await rejection(client.call("forge_read_pr", { url }))).toMatchObject(refusedWith(-32006));
  expect(await rejection(client.call("forge_update_pr", { url, draft: true }))).toMatchObject(refusedWith(-32006));
});

test("a fault refuses the next call of its method, which then changes nothing", async () => {
  const { forge, client, statuses } = start();
  forge.failNext({ method: "forge_create_pr", reason: "transient_error" });
  forge.failNext({ method: "forge_create_pr", reason: "already_open" });
  forge.failNext({ method: "forge_read_pr", reason: "not_found" });
  const url = forge.seed({ ...SEED, branch: MAIN });
  expect(await rejection(client.call("forge_read_pr", { url }))).toMatchObject(refusedWith(-32006));
  expect(await rejection(client.call("forge_create_pr", CREATE))).toMatchObject(refusedWith(-32603));
  expect(await rejection(client.call("forge_create_pr", CREATE))).toMatchObject(refusedWith(-32020));
  expect(await client.call("forge_find_pr", { repo: REPO, branch: BRANCH })).toEqual({ pr: null });
  await client.call("forge_create_pr", CREATE);
  expect(statuses).toEqual([404, 500, 409, 200, 200]);
});

test("forge_read_pr cannot be refused as closed", () => {
  const possible: ForgeFault = { method: "forge_update_pr", reason: "closed" };
  // @ts-expect-error A closed pull request can be read (docs/design/wire-v0.md, 8.2).
  const impossible: ForgeFault = { method: "forge_read_pr", reason: "closed" };
  expect([possible.method, impossible.method]).toEqual(["forge_update_pr", "forge_read_pr"]);
});

test("the head and what is returned can be wrong", async () => {
  const { forge, client } = start();
  const url = forge.seed(SEED);
  forge.alterNext("forge_update_pr", { base: branchName("elsewhere"), open: false });
  expect(await client.call("forge_update_pr", { url, body: "x" })).toMatchObject({ pr: { base: "elsewhere", open: false } });
  expect(await client.call("forge_read_pr", { url })).toMatchObject({ pr: { base: MAIN, open: true, body: "x" } });
  forge.setHead(url, OTHER_COMMIT);
  expect(await client.call("forge_read_pr", { url })).toMatchObject({ pr: { commit: OTHER_COMMIT } });
});
