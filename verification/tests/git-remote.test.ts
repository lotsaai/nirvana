import { expect, test } from "bun:test";
import { join } from "node:path";
import { branchName, commitId, gitRef } from "@nirvana/wire";
import { git } from "../src/git.ts";
import { type BundleClaim, GitRemote } from "../src/git-remote.ts";
import { BRANCH, newExecutionId, rejection, scratchDir, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const MAIN = branchName("main");
const text = (bytes: Uint8Array | null) => (bytes ? new TextDecoder().decode(bytes) : null);

async function seeded() {
  const dir = await scratchDir(defer);
  const remote = await GitRemote.create(join(dir, "origin"));
  const base = await remote.seed({ "README.md": "hello\n", "src/a b.txt": "a\n" });
  return { dir, remote, base };
}

/** A clone with one more commit on the work branch, which is not pushed. */
async function workOn(remote: GitRemote, dir: string, message: string) {
  const clone = join(dir, "clone");
  await git(dir, ["clone", "--quiet", remote.url, clone]);
  await git(clone, ["checkout", "--quiet", "-b", BRANCH]);
  await Bun.write(join(clone, "new.bin"), new Uint8Array([0, 255, 1]));
  await git(clone, ["add", "--all"]);
  await git(clone, ["commit", "--quiet", "--cleanup=verbatim", "-m", message]);
  return { clone, tip: commitId(await git(clone, ["rev-parse", "HEAD"])) };
}

const bundleOf = async (dir: string, clone: string, ...revisions: string[]) => {
  const file = join(dir, "work.bundle");
  await git(clone, ["bundle", "create", "--quiet", file, ...revisions]);
  return Bun.file(file).bytes();
};

test("seeded files are read back at a ref, to the byte", async () => {
  const { remote, base } = await seeded();
  const binary = new Uint8Array([0, 128, 255, 10]);
  await remote.pushCommit(BRANCH, { message: "Binary", files: { "x.bin": binary }, deletes: ["README.md"] });

  expect(text(await remote.readFile(MAIN, "README.md"))).toBe("hello\n");
  expect(text(await remote.readFile(base, "src/a b.txt"))).toBe("a\n");
  expect(await remote.readFile(BRANCH, "x.bin")).toEqual(binary);
  expect(await remote.readFile(BRANCH, "README.md")).toBeNull();
  expect(await remote.readFile(MAIN, "src")).toBeNull();
  expect(await remote.branches()).toEqual([MAIN, BRANCH]);
  expect(await remote.tip(branchName("absent"))).toBeNull();
});

test("a competing commit refuses the push of a clone that does not have it", async () => {
  const { dir, remote, base } = await seeded();
  const { clone } = await workOn(remote, dir, "Mine");
  const theirs = await remote.pushCommit(BRANCH, { message: "Theirs", files: { "t.txt": "t" } });
  const error = await rejection(git(clone, ["push", "--quiet", "origin", BRANCH]));
  expect(error.message).toContain("rejected");
  expect(await remote.tip(BRANCH)).toBe(theirs);
  expect(await remote.commits(BRANCH)).toMatchObject([
    { id: theirs, parents: [base], subject: "Theirs" },
    { id: base, parents: [] },
  ]);
});

test("a message with --- is read whole, and its trailer is found", async () => {
  const { remote } = await seeded();
  const execution = newExecutionId();
  const message = `Subject\n\nBefore\n---\nAfter: not a trailer\n\nNirvana-Execution: ${execution}\n`;
  await remote.pushCommit(BRANCH, { message });
  const [commit] = await remote.commits(BRANCH);
  expect(commit).toMatchObject({ subject: "Subject", message, executions: [execution] });
});

test("the newest commit of an execution is chosen by ancestry, not by date, and later commits of others are ignored", async () => {
  const { dir, remote } = await seeded();
  const execution = newExecutionId();
  const trailer = `\n\nNirvana-Execution: ${execution}\n`;
  const { clone } = await workOn(remote, dir, `First${trailer}`);
  const second = `Second${trailer}`;
  const older = [
    `commit refs/heads/${BRANCH}`,
    "committer Clock <clock@example.test> 1000000000 +0000",
    `data ${second.length}`,
    second,
    `from refs/heads/${BRANCH}^0`,
    "",
  ];
  await git(clone, ["fast-import", "--quiet"], new TextEncoder().encode(older.join("\n")));
  await git(clone, ["push", "--quiet", "origin", BRANCH]);
  await remote.pushCommit(BRANCH, { message: "Operator" });
  await remote.pushCommit(BRANCH, { message: `Other\n\nNirvana-Execution: ${newExecutionId()}\n` });

  expect(await remote.newestCommitOf(BRANCH, execution)).toMatchObject({ subject: "Second" });
  expect(await remote.newestCommitOf(BRANCH, newExecutionId())).toBeNull();
  expect(await rejection(remote.commits(gitRef("absent")))).toBeInstanceOf(Error);
});

test("a bundle with exactly the new commits is accepted", async () => {
  const { dir, remote } = await seeded();
  const base = await remote.pushCommit(MAIN, { message: "Second on main", files: { b: "b" } });
  const { clone, tip } = await workOn(remote, dir, "Work");
  const bundle = await bundleOf(dir, clone, `${base}..${BRANCH}`);
  expect(await remote.verifyBundle({ bundle, base, branch: BRANCH, tip })).toEqual([tip]);
});

test("a bundle with more than the new commits, another tip or another branch is refused", async () => {
  const { dir, remote } = await seeded();
  const base = await remote.pushCommit(MAIN, { message: "Second on main", files: { b: "b" } });
  const { clone, tip } = await workOn(remote, dir, "Work");
  const good = await bundleOf(dir, clone, `${base}..${BRANCH}`);
  const whole = await bundleOf(dir, clone, BRANCH);
  const refusal = async (claim: BundleClaim) => (await rejection(remote.verifyBundle(claim))).message;

  expect(await refusal({ bundle: whole, base, branch: BRANCH, tip })).toContain(`does not declare ${base}`);
  expect(await refusal({ bundle: good, base, branch: BRANCH, tip: base })).toContain("expected");
  expect(await refusal({ bundle: good, base, branch: branchName("other"), tip })).toContain("expected");
  expect(await refusal({ bundle: new Uint8Array(), base, branch: BRANCH, tip })).toContain("bundle verify");
});

test("a bundle whose base is not the one that is claimed is refused", async () => {
  const { dir, remote, base: older } = await seeded();
  const base = await remote.pushCommit(MAIN, { message: "Second on main", files: { b: "b" } });
  const { clone, tip } = await workOn(remote, dir, "Work");
  const bundle = await bundleOf(dir, clone, `${base}..${BRANCH}`);
  const error = await rejection(remote.verifyBundle({ bundle, base: older, branch: BRANCH, tip }));
  expect(error.message).toContain("bundle verify");
});

test("a base that is no longer the tip of a branch is found, also by a client of the older protocol", async () => {
  const { dir, remote, base } = await seeded();
  const { clone, tip } = await workOn(remote, dir, "Work");
  await remote.pushCommit(MAIN, { message: "Later on main" });
  const bundle = await bundleOf(dir, clone, `${base}..${BRANCH}`);
  expect(await remote.verifyBundle({ bundle, base, branch: BRANCH, tip })).toEqual([tip]);

  const old = join(dir, "old.git");
  await git(dir, ["init", "--quiet", "--bare", old]);
  await git(old, ["-c", "protocol.version=0", "fetch", "--quiet", "--depth=1", remote.url, base]);
  expect(await git(old, ["rev-parse", "FETCH_HEAD"])).toBe(base);
});

/** The same bundle, whose header also says that it needs `base`. */
function declaring(bundle: Uint8Array, base: string): Uint8Array {
  const end = bundle.indexOf(10) + 1;
  return Buffer.concat([bundle.subarray(0, end), new TextEncoder().encode(`-${base} \n`), bundle.subarray(end)]);
}

test("a bundle with a history that is unrelated to the base is refused", async () => {
  const { dir, remote, base } = await seeded();
  const clone = join(dir, "clone");
  await git(dir, ["clone", "--quiet", remote.url, clone]);
  await git(clone, ["checkout", "--quiet", "--orphan", BRANCH]);
  await git(clone, ["commit", "--quiet", "-m", "Unrelated"]);
  const tip = commitId(await git(clone, ["rev-parse", "HEAD"]));
  const bundle = await bundleOf(dir, clone, BRANCH);
  const refusal = async (bytes: Uint8Array) => (await rejection(remote.verifyBundle({ bundle: bytes, base, branch: BRANCH, tip }))).message;

  expect(await refusal(bundle)).toContain(`does not declare ${base}`);
  expect(await refusal(declaring(bundle, base))).toContain(`${base} is not an ancestor of ${tip}`);
});

test("a bundle with the whole history is refused when its base is the first commit", async () => {
  const { dir, remote, base } = await seeded();
  const { clone, tip } = await workOn(remote, dir, "Work");
  const bundle = await bundleOf(dir, clone, BRANCH);
  const refusal = async (bytes: Uint8Array) => (await rejection(remote.verifyBundle({ bundle: bytes, base, branch: BRANCH, tip }))).message;

  expect(await refusal(bundle)).toContain(`does not declare ${base}`);
  expect(await refusal(declaring(bundle, base))).toContain(`holds more than ${base}..${BRANCH}: ${base}`);
});

test.each([
  ["a comma", ",x"],
  ["a folded line", "\n x"],
])("a trailer with %s after the id does not name the execution", async (_name, rest) => {
  const { remote } = await seeded();
  const execution = newExecutionId();
  await remote.pushCommit(BRANCH, { message: `Work\n\nNirvana-Execution: ${execution}${rest}\n` });
  expect(await remote.newestCommitOf(BRANCH, execution)).toBeNull();
  expect((await remote.commits(BRANCH))[0]?.executions).toHaveLength(1);
});

test("every trailer of a commit is read", async () => {
  const { remote } = await seeded();
  const [one, two] = [newExecutionId(), newExecutionId()];
  await remote.pushCommit(BRANCH, { message: `Work\n\nNirvana-Execution: ${one}\nNirvana-Execution: ${two}\n` });
  expect((await remote.commits(BRANCH))[0]?.executions).toEqual([one, two]);
});
