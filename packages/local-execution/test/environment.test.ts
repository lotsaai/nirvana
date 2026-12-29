import { afterAll, afterEach, beforeAll, expect, test, vi } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { branchName, commitId, executionId, gitRef, repositoryUrl } from "@nirvana/wire";
import type { AgentEvent, WorkspaceMeta } from "@nirvana/wire";
import type { JobRun } from "@nirvana/worker";
import { gitRepository, localEnvironment } from "../src/index.ts";
import { exclusively } from "../src/lib/git.ts";

// Real repositories, workspaces and processes, each in a temporary folder. What the worker makes of them is in verification/.
const EXECUTION = executionId("01950000-0000-7000-8000-000000000001");
const BRANCH = branchName("feature");
const TRAILER = `Nirvana-Execution: ${EXECUTION}`;
const MESSAGE = `Add the thing\n\nWhat was done\n---\n# not a comment\n\n${TRAILER}`;
const NEVER = new AbortController().signal;
const DRIVERS = [
  ["jj", "worktree"],
  ["worktree", "jj"],
] as const;
type Driver = WorkspaceMeta["driver"];

const { GIT_CONFIG_GLOBAL, JJ_CONFIG } = process.env;
let home = "";
beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), "nirvana-identity-"));
  // These lines mean the same to Git and in TOML.
  const file = join(home, "identity.toml");
  writeFileSync(file, '[user]\nname = "Worker"\nemail = "worker@example.test"\n');
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: file, JJ_CONFIG: file });
});
afterAll(async () => {
  for (const [name, value] of Object.entries({ GIT_CONFIG_GLOBAL, JJ_CONFIG })) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(home, { recursive: true, force: true });
});
const undo: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const action of undo.splice(0).toReversed()) await action();
});

const attempt = (cwd: string, ...command: readonly string[]) => Bun.spawnSync([...command], { cwd, env: process.env });
function command(cwd: string, ...args: readonly string[]): string {
  const { exitCode, stdout, stderr } = attempt(cwd, ...args);
  if (exitCode !== 0) throw new Error(`${args.join(" ")}: ${stderr.toString()}`);
  return stdout.toString().trimEnd();
}

/** A repository upstream with a first commit, and someone who pushes to it. */
async function startRemote() {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-local-"));
  undo.push(() => rm(dir, { recursive: true, force: true }));
  const [origin, author] = [join(dir, "origin"), join(dir, "author")];
  for (const folder of [origin, author]) mkdirSync(folder);
  command(origin, "git", "init", "--quiet", "--bare", "--initial-branch=main");
  command(author, "git", "init", "--quiet", "--initial-branch=main");
  const publish = (branch: string, files: Readonly<Record<string, string | null>>) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(author, path));
      else writeFileSync(join(author, path), content);
    }
    command(author, "git", "add", "--all");
    command(author, "git", "commit", "--quiet", "--message=Theirs");
    command(author, "git", "push", "--quiet", origin, `HEAD:refs/heads/${branch}`);
    return commitId(command(author, "git", "rev-parse", "HEAD"));
  };
  const base = publish("main", { "a.txt": "base\n", "old.txt": "old\n", ".gitignore": "*.log\n" });
  const tip = (branch: string = BRANCH) =>
    attempt(origin, "git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).stdout.toString().trim();
  const show = (path: string) => attempt(origin, "git", "show", `${BRANCH}:${path}`);
  return { dir, origin, repo: repositoryUrl(pathToFileURL(origin).href), base, publish, tip, show };
}
type Remote = Awaited<ReturnType<typeof startRemote>>;

async function startMachine({ dir, repo }: Remote, driver: Driver, name: string = driver, agent = "true") {
  const settings = { dataDir: join(dir, name), driver, agentBin: agent };
  const [environment, repository] = [localEnvironment(settings), gitRepository(settings.dataDir)];
  await repository.resolve(repo, gitRef("main"), NEVER);
  const prepare = (base = commitId(command(join(dir, "origin"), "git", "rev-parse", "main"))) =>
    environment.prepare({ execution: EXECUTION, repo, base, baseRef: gitRef("main"), branch: BRANCH });
  return { settings, environment, repository, prepare };
}

/** Commits everything in a workspace, as an agent does. */
function commit(driver: Driver, path: string, message = MESSAGE): void {
  if (driver === "worktree") {
    command(path, "git", "add", "--all");
    command(path, "git", "commit", "--quiet", "--cleanup=verbatim", `--message=${message}`);
    return;
  }
  command(path, "jj", "commit", `--message=${message}`);
  command(path, "jj", "bookmark", "set", BRANCH, "-r", "@-");
  command(path, "jj", "git", "export");
}
const CLEAN = { uncommittedPaths: [], untrackedPaths: [], conflictedPaths: [] };

test.each(DRIVERS)("work of %s is published by a worker with %s, as it is", async (driver, other) => {
  const remote = await startRemote();
  const { repo, base } = remote;
  const { environment, prepare } = await startMachine(remote, driver);
  const { path } = await prepare();
  // By itself jj leaves out a file of this size.
  const binary = crypto.getRandomValues(new Uint8Array(65_536));
  const large = Buffer.concat(Array.from({ length: 24 }, () => binary));
  writeFileSync(join(path, "data.bin"), large);
  writeFileSync(join(path, "work.txt"), "work\n");
  writeFileSync(join(path, "debug.log"), "ignored");
  rmSync(join(path, "old.txt"));
  const { ref, facts } = await environment.snapshot(EXECUTION);
  expect(facts).toMatchObject({ differsFromBase: true, deletedFromBase: ["old.txt"], branchTip: base });
  expect(await environment.compare(EXECUTION, ref)).toEqual({ differsFromBase: true, deletedFromBase: ["old.txt"] });
  commit(driver, path);
  const inspected = await environment.inspect(EXECUTION, ref);
  expect(inspected).toMatchObject({ ...CLEAN, deletedSinceSnapshot: [], head: { message: MESSAGE, isDescendantOfBase: true } });
  const head = inspected.head?.commit;
  if (!head) throw new Error("expected a commit");
  expect(inspected.branchTip).toBe(head);

  // The next worker has nothing but the bundle.
  const next = await startMachine(remote, other);
  const work = await environment.exportWork(EXECUTION, base, head);
  const workToPush = { base, content: work };
  const fresh = await startMachine(remote, other, "push");
  const request = { repo, branch: BRANCH, commit: head, work: workToPush };
  if (driver === "worktree") {
    const wrong = commitId("c".repeat(40));
    const mismatch = await startMachine(remote, other, "mismatch");
    await expect(mismatch.repository.push({ ...request, commit: wrong }, NEVER)).rejects.toThrow(`does not lead to ${wrong}`);
    expect(remote.tip()).toBe("");
  }
  expect(await fresh.repository.push(request, NEVER)).toBe("pushed");
  expect(await fresh.repository.message(repo, head)).toBe(MESSAGE);
  expect(remote.tip()).toBe(head);
  expect(await next.repository.importWork(repo, BRANCH, work)).toBe(head);
  expect(await next.repository.message(repo, head)).toBe(MESSAGE);
  expect(await next.repository.push({ repo, branch: BRANCH, commit: head, work: null }, NEVER)).toBe("pushed");
  expect(remote.tip()).toBe(head);
  expect(Buffer.from(remote.show("data.bin").stdout).equals(large)).toBe(true);
  expect([remote.show("old.txt").exitCode, remote.show("debug.log").exitCode]).toEqual([128, 128]);
  expect(command(remote.origin, "git", "log", "--format=%an <%ae> %P", `main..${BRANCH}`)).toBe(`Worker <worker@example.test> ${base}`);
  expect(await next.repository.fetch(repo, BRANCH, NEVER)).toBe(head);
  expect(await next.repository.mentioning(repo, BRANCH, TRAILER)).toEqual([head]);
  const { path: continued } = await next.prepare(head);
  expect(readFileSync(join(continued, "work.txt"), "utf8")).toBe("work\n");

  await environment.destroy(EXECUTION);
  expect(existsSync(path)).toBe(false);
});

test.each(["jj", "worktree"] as const)("what a publishing agent has spoiled is seen, and undone (%s)", async (driver) => {
  const remote = await startRemote();
  const { environment, prepare } = await startMachine(remote, driver);
  const { path } = await prepare();
  writeFileSync(join(path, "work.txt"), "work\n");
  rmSync(join(path, "old.txt"));
  const { ref } = await environment.snapshot(EXECUTION);
  rmSync(join(path, "work.txt"));
  writeFileSync(join(path, "old.txt"), "old\n");
  writeFileSync(join(path, "x.txt"), "x");
  commit(driver, path, "Wrong");
  writeFileSync(join(path, "left.txt"), "x");
  const spoiled = await environment.inspect(EXECUTION, ref);
  expect(spoiled).toMatchObject({ deletedSinceSnapshot: ["work.txt"], deletedFromBase: [], head: { message: "Wrong" } });
  expect([...spoiled.uncommittedPaths, ...spoiled.untrackedPaths]).toEqual(["left.txt"]);

  await environment.reset(EXECUTION, ref);
  expect(readFileSync(join(path, "work.txt"), "utf8")).toBe("work\n");
  expect(["old.txt", "left.txt", "x.txt"].map((file) => existsSync(join(path, file)))).toEqual([false, false, false]);
  expect(await environment.facts(EXECUTION)).toMatchObject({ branchTip: remote.base, head: { commit: remote.base } });
});

test.each(["jj", "worktree"] as const)("a competing push is refused, fetched and merged (%s)", async (driver) => {
  const remote = await startRemote();
  const { repo } = remote;
  const before = remote.publish(BRANCH, { "a.txt": "start\n", "gone.txt": "g" });
  const { environment, repository, prepare } = await startMachine(remote, driver);
  const { path } = await prepare(before);
  const file = join(path, "a.txt");
  writeFileSync(file, "ours\n");
  commit(driver, path);
  const ours = (await environment.facts(EXECUTION)).head?.commit;
  if (!ours) throw new Error("expected a commit");
  const theirs = remote.publish(BRANCH, { "a.txt": "theirs\n", "t.txt": "t", "gone.txt": null });
  expect(await repository.fetched(repo, BRANCH)).toBe(before);
  const push = (id: typeof ours) => repository.push({ repo, branch: BRANCH, commit: id, work: null }, NEVER);
  expect(await push(ours)).not.toBe("pushed");
  expect(remote.tip()).toBe(theirs);
  expect(await repository.fetch(repo, BRANCH, NEVER)).toBe(theirs);
  expect(await repository.fetched(repo, BRANCH)).toBe(theirs);
  expect(await repository.mergeBase(repo, ours, theirs)).toBe(before);
  expect(await repository.changedFiles(repo, "deleted", before, theirs)).toEqual(["gone.txt"]);
  expect(await repository.changedFiles(repo, "modified", before, theirs)).toEqual(["a.txt"]);

  const merge = async () => {
    await environment.checkout(EXECUTION, ours);
    expect(await environment.facts(EXECUTION)).toMatchObject({ ...CLEAN, head: { commit: ours } });
    expect(readFileSync(file, "utf8")).toBe("ours\n");
    if (driver === "jj") command(path, "jj", "new", "@-", theirs);
    else expect(attempt(path, "git", "merge", "--quiet", "--no-commit", theirs).exitCode).toBe(1);
  };
  await merge();
  const merging = await environment.facts(EXECUTION);
  expect(merging.conflictedPaths).toHaveLength(1);
  if (driver === "jj") expect(merging.head).toBeNull();
  else expect(merging.uncommittedPaths).toContain("MERGE_HEAD");
  await merge();
  writeFileSync(file, "both\n");
  commit(driver, path);
  const facts = await environment.facts(EXECUTION);
  expect(facts).toMatchObject(CLEAN);
  const merged = facts.head?.commit;
  if (!merged) throw new Error("expected a commit");
  for (const side of [ours, theirs]) expect(await repository.isAncestor(repo, side, merged)).toBe(true);
  expect(await push(merged)).toBe("pushed");
  expect(remote.show("a.txt").stdout.toString()).toBe("both\n");
  expect(remote.show("gone.txt").exitCode).toBe(128);
});

test.each(["jj", "worktree"] as const)("a workspace whose creation was interrupted is made again (%s)", async (driver) => {
  const remote = await startRemote();
  const { prepare } = await startMachine(remote, driver);
  const { path, repoPath } = await prepare();
  // Git keeps the worktree that it was making locked.
  if (driver === "worktree") command(repoPath, "git", "worktree", "lock", path);
  writeFileSync(join(path, "partial"), "x");
  await prepare();
  expect([existsSync(join(path, "partial")), readFileSync(join(path, "a.txt"), "utf8")]).toEqual([false, "base\n"]);
});

test("a push that is stopped does not reach the branch, and leaves no process", async () => {
  const remote = await startRemote();
  const { repo, base } = remote;
  const { repository } = await startMachine(remote, "worktree");
  const [held, ended] = [Promise.withResolvers<null>(), Promise.withResolvers<null>()];
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { open: () => held.resolve(null), data: () => {}, close: () => ended.resolve(null) },
  });
  undo.push(() => server.stop(true));
  const hold = `await Bun.connect({ hostname: "127.0.0.1", port: ${server.port}, socket: { data() {} } })`;
  writeFileSync(join(remote.origin, "hooks/pre-receive"), `#!/bin/sh\nexec '${process.execPath}' -e '${hold}'\n`, { mode: 0o755 });
  const lost = new AbortController();
  const push = repository.push({ repo, branch: BRANCH, commit: base, work: null }, lost.signal);
  await held.promise;
  lost.abort(new Error("the lease ran out"));
  await expect(push).rejects.toThrow("the lease ran out");
  await ended.promise;
  expect(remote.tip()).toBe("");
});

test("a revision is a branch, a tag or a commit, and no expression", async () => {
  const remote = await startRemote();
  const { repo, base } = remote;
  const { repository } = await startMachine(remote, "worktree");
  const resolve = (ref: string) => repository.resolve(repo, gitRef(ref), NEVER);
  expect(await resolve("main")).toEqual({ commit: base, isBranch: true, defaultBranch: branchName("main") });
  expect(await resolve(base)).toMatchObject({ commit: base, isBranch: false });
  command(remote.origin, "git", "tag", "v1", base);
  remote.publish("main", { later: "moved" });
  expect(await resolve("v1")).toMatchObject({ commit: base, isBranch: false });
  for (const name of ["main~1", "main~0", "nowhere", "HEAD", "--all", "main@{0}"]) expect((await resolve(name)).commit, name).toBeNull();
  const nowhere = commitId("b".repeat(40));
  expect([await repository.obtain(repo, base, NEVER), await repository.obtain(repo, nowhere, NEVER)]).toEqual([true, false]);
});

/** A machine whose agent is this program, and a run of it that has said its first word. */
async function startAgent(program: string, prompt = "Do it") {
  const remote = await startRemote();
  const agent = join(remote.dir, "agent");
  writeFileSync(agent, `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
  const { settings, environment, prepare } = await startMachine(remote, "worktree", "machine", agent);
  const { path } = await prepare();
  const request: JobRun = { role: "job", execution: EXECUTION, agent: "claude", prompt };
  const ref = await environment.reserve(request);
  undo.push(() => environment.stop(ref));
  const events = environment.begin(ref)[Symbol.asyncIterator]();
  const { value } = await events.next();
  const said: AgentEvent | undefined = value;
  if (said?.type !== "message") throw new Error("expected a message");
  return { settings, environment, path, ref, events, said: said.text };
}
const SAY = 'const say = (text) => console.log(JSON.stringify({ type: "message", text: String(text) }));';
const isAlive = (pid: number): boolean => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("an agent works in the workspace, is told its job, and its session comes back to the byte", async () => {
  const program = `${SAY}
for await (const line of console) {
  const command = JSON.parse(line);
  await Bun.write(command.session_dir + "/deep/raw", new Uint8Array([0, 1, 255]));
  say(JSON.stringify([process.cwd(), process.env.NIRVANA_EXECUTION_ID, command.workspace, command.prompt]));
  break;
}`;
  const { environment, path, ref, events, said } = await startAgent(program);
  expect(JSON.parse(said)).toEqual([path, EXECUTION, path, "Do it"]);
  expect((await events.next()).done).toBe(true);
  expect(await environment.lastWrite(ref)).toBeGreaterThan(0);
  const files = await environment.transcript(EXECUTION, null);
  expect(files.map((file) => file.path)).toEqual(["deep/raw"]);
  expect(Buffer.concat(await Array.fromAsync(files[0]?.content.open() ?? []))).toEqual(Buffer.from([0, 1, 255]));
});

test("an agent that never reads its prompt is heard, and stopped", async () => {
  // Far more than a pipe holds, so that who waited for the prompt to be taken would never get to the first event.
  const { environment, ref, events, said } = await startAgent(`${SAY} say(process.pid); process.stdin.ref();`, "x".repeat(4 * 1024 ** 2));
  expect(isAlive(Number(said))).toBe(true);
  await environment.stop(ref);
  expect(isAlive(Number(said))).toBe(false);
  expect((await events.next()).done).toBe(true);
});

test("what an agent has left behind ends with its run, also when another worker process stops it", async () => {
  const program = `${SAY}
const stray = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], detached: true });
stray.unref();
say(process.pid + " " + stray.pid);
process.stdin.resume();`;
  const { settings, ref, said } = await startAgent(program);
  const pids = said.split(" ").map(Number);
  expect(pids.map(isAlive)).toEqual([true, true]);
  // It has only what is on the disk.
  await localEnvironment(settings).stop(ref);
  expect(pids.map(isAlive)).toEqual([false, false]);
});

test("a program that there is not is refused before a run has a name", async () => {
  const remote = await startRemote();
  const { environment } = await startMachine(remote, "worktree", "machine", join(remote.dir, "no-agent"));
  const request: JobRun = { role: "job", execution: EXECUTION, agent: "claude", prompt: "Do it" };
  await expect(environment.reserve(request)).rejects.toThrow("no-agent is not a program");
});

test("restoring session files refuses collisions and preserves the first bytes", async () => {
  const { environment, prepare } = await startMachine(await startRemote(), "worktree");
  await prepare();
  async function* files(text: string) {
    yield {
      path: "deep/session",
      parts: (async function* () {
        yield Buffer.from(text);
      })(),
    };
  }
  await environment.restoreSession(EXECUTION, files("first"));
  await expect(environment.restoreSession(EXECUTION, files("second"))).rejects.toThrow("EEXIST");
  const [file] = await environment.transcript(EXECUTION, null);
  expect(file?.path).toBe("deep/session");
  expect(Buffer.concat(await Array.fromAsync(file?.content.open() ?? [])).toString()).toBe("first");
});

test("abort lets a cooperating agent finish before stop", async () => {
  const { environment, ref, events, said } = await startAgent(
    `${SAY} say(process.pid);for await(const line of console){if(JSON.parse(line).type==="abort"){say("aborted");break}}`,
  );
  await environment.abort(ref);
  expect(isAlive(Number(said))).toBe(false);
  expect((await events.next()).value).toEqual({ type: "message", text: "aborted" });
  expect((await events.next()).done).toBe(true);
});

test("abort waits two seconds for an uncooperative agent, then stop kills it", async () => {
  const { environment, ref, said, events } = await startAgent(
    `${SAY} say(process.pid);for await(const line of console){if(JSON.parse(line).type==="abort")say("ignored")}`,
  );
  vi.useFakeTimers();
  try {
    const abort = environment.abort(ref);
    expect((await events.next()).value).toEqual({ type: "message", text: "ignored" });
    let expired = false;
    void abort.then(() => {
      expired = true;
    });
    await vi.advanceTimersByTimeAsync(1999);
    expect(expired).toBe(false);
    vi.advanceTimersByTime(1);
    await abort;
    expect(vi.getTimerCount()).toBe(0);
    expect(isAlive(Number(said))).toBe(true);
  } finally {
    vi.useRealTimers();
  }
  await environment.stop(ref);
  expect(isAlive(Number(said))).toBe(false);
});

test("mirror writers serialize only on the same repository and release after failure", async () => {
  const remote = await startRemote();
  const mirror = { dataDir: remote.dir, repo: remote.repo, signal: NEVER };
  const entered = Promise.withResolvers<null>();
  const release = Promise.withResolvers<null>();
  const order: string[] = [];
  const first = exclusively(mirror, async () => {
    entered.resolve(null);
    await release.promise;
    order.push("first");
    throw new Error("failed");
  });
  await entered.promise;
  const next = exclusively({ ...mirror }, async () => order.push("next"));
  await exclusively({ ...mirror, dataDir: join(remote.dir, "other") }, async () => order.push("other"));
  expect(order).toEqual(["other"]);
  release.resolve(null);
  await expect(first).rejects.toThrow("failed");
  await next;
  expect(order).toEqual(["other", "first", "next"]);
});
