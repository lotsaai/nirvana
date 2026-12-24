import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPullRequest, pageOf, readPullRequest } from "./index.ts";

const path = process.env.PATH;
let bin: string;
beforeEach(() => {
  bin = mkdtempSync(join(tmpdir(), "forge-"));
  process.env.PATH = `${bin}:${path}`;
});
afterEach(() => {
  process.env.PATH = path;
  rmSync(bin, { recursive: true, force: true });
});
/** The forge's command prints this. */
function prints(tool: "gh" | "gt", output: object | string): void {
  const text = typeof output === "string" ? output : JSON.stringify(output);
  writeFileSync(join(bin, tool), `#!/bin/sh\ncat <<'END'\n${text}\nEND\n`);
  chmodSync(join(bin, tool), 0o755);
}
const commit = "a".repeat(40);

test("GitHub's and Gitea's fields give the same PR", async () => {
  const url = "https://github.com/o/r/pull/1";
  prints("gh", { url, state: "OPEN", isDraft: true, headRefName: "b", headRefOid: commit, body: "text" });
  expect(await readPullRequest(url)).toMatchObject({ url, open: true, draft: true, branch: "b", commit });
  const gitea = "https://git.example.com/o/r/pulls/1";
  prints("gt", { url: gitea, state: "closed", draft: false, head: "b", head_sha: commit, body: "text" });
  expect(await readPullRequest(gitea)).toMatchObject({ url: gitea, open: false, draft: false, branch: "b", commit });
});

test("only the PR of exactly this branch is found", async () => {
  prints("gh", [
    { url: "https://github.com/o/r/pull/1", state: "OPEN", isDraft: false, headRefName: "b2", headRefOid: commit, body: "text" },
  ]);
  expect(await findPullRequest("git@github.com:o/r.git", "b")).toBeNull();
  expect((await findPullRequest("git@github.com:o/r.git", "b2"))?.branch).toBe("b2");
});

test("output that is not a PR is an error that says what is missing", async () => {
  const url = "https://github.com/o/r/pull/1";
  const good = { url, state: "OPEN", isDraft: false, headRefName: "b", headRefOid: commit, body: "text" };
  for (const [output, error] of [
    [{ ...good, headRefOid: "abc" }, /not a full commit id/u],
    [{ ...good, isDraft: "no" }, /has no isDraft/u],
    [{ state: "OPEN" }, /has no/u],
    ["[]", /is not an object/u],
  ] as const) {
    prints("gh", output);
    await expect(readPullRequest(url)).rejects.toThrow(error);
  }
  prints("gh", good);
  await expect(findPullRequest("https://github.com/o/r", "b")).rejects.toThrow(/did not print a list/u);
});

test("the page of a repository, however its address is written", () => {
  for (const repo of [
    "git@github.com:o/r.git",
    "ssh://git@github.com:22/o/r.git",
    "https://github.com/o/r.git",
    "https://github.com/o/r/",
  ]) {
    expect(pageOf(repo)).toBe("https://github.com/o/r");
  }
});
