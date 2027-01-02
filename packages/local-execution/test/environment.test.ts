import { afterAll, afterEach, beforeAll, expect, test, vi } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { isRunning } from "@nirvana/juggler";
import { branchName, commentId, commitId, executionId, gitRef, renderQuestions, repositoryUrl } from "@nirvana/wire";
import type { AgentEvent, WorkspaceMeta } from "@nirvana/wire";
import { type JobRun, type PublishingRun, runRef } from "@nirvana/worker";
import { gitRepository, localEnvironment, openDatabase } from "../src/index.ts";
import { executionFolder } from "../src/lib/files.ts";
import { exclusively, mirrorPath } from "../src/lib/git.ts";
import { forgetProcess, localRunRef, recordedProcess, rememberProcess } from "../src/processes.ts";
import { workspaceHub } from "../src/workspace.ts";

// Real repositories, workspaces and processes, each in a temporary folder. What the worker makes of them is in verification/.
const EXECUTION = executionId("01950000-0000-7000-8000-000000000001");
const BRANCH = branchName("feature");
const TRAILER = `Nirvana-Execution: ${EXECUTION}`;
const MESSAGE = `Add the thing\n\nWhat was done\n---\n# not a comment\n\n${TRAILER}`;
const NEVER = new AbortController().signal;
const REPOSITORY_TIMEOUT_MS = process.platform === "win32" ? 35_000 : 20_000;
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
  writeFileSync(file, '[user]\nname = "Worker"\nemail = "worker@example.test"\n[core]\nautocrlf = false\n');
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

function openTestDatabase(dataDir: string) {
  const client = openDatabase(dataDir);
  undo.push(() => {
    client.close();
    // Drizzle's transient statements can keep a closed SQLite database file open until GC on Windows.
    if (process.platform === "win32") Bun.gc(true);
  });
  return client;
}

const attempt = (cwd: string, ...command: readonly string[]) => Bun.spawnSync([...command], { cwd, env: process.env });
function command(cwd: string, ...args: readonly string[]): string {
  const { exitCode, stdout, stderr } = attempt(cwd, ...args);
  if (exitCode !== 0) throw new Error(`${args.join(" ")}: ${stderr.toString()}`);
  return stdout.toString().trimEnd();
}

/** A repository upstream with a first commit, and someone who pushes to it. */
async function startRemote(...format: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-local-"));
  undo.push(() => rm(dir, { recursive: true, force: true }));
  const [origin, author] = [join(dir, "origin"), join(dir, "author")];
  for (const folder of [origin, author]) mkdirSync(folder);
  command(origin, "git", "init", "--quiet", "--bare", "--initial-branch=main", ...format);
  command(author, "git", "init", "--quiet", "--initial-branch=main", ...format);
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

async function startMachine({ dir, repo }: Remote, driver: Driver, name: string = driver, agent: string | null = "true") {
  const settings = { dataDir: join(dir, name), driver, ...(agent === null ? {} : { agentBin: agent }) };
  const client = openTestDatabase(settings.dataDir);
  const [environment, repository] = [localEnvironment(client, settings), gitRepository(settings.dataDir)];
  await repository.resolve(repo, gitRef("main"), NEVER);
  const prepare = (base = commitId(command(join(dir, "origin"), "git", "rev-parse", "main"))) =>
    environment.prepare({ execution: EXECUTION, repo, base, baseRef: gitRef("main"), branch: BRANCH });
  return { client, settings, environment, repository, prepare };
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

test.each(["--object-format=sha256", "--ref-format=reftable"])(
  "auto selects the driver per mirror with %s",
  async (format) => {
    const compatible = await startRemote();
    const incompatible = await startRemote(format);
    const dataDir = join(compatible.dir, "machine");
    const repository = gitRepository(dataDir);
    const client = openTestDatabase(dataDir);
    const environment = localEnvironment(client, { dataDir });
    const mirror = mirrorPath({ dataDir, repo: incompatible.repo, signal: NEVER });
    command(compatible.dir, "git", "init", "--bare", format, mirror);
    const baseRef = gitRef("main");
    for (const { repo } of [compatible, incompatible]) await repository.resolve(repo, baseRef, NEVER);

    const request = { execution: EXECUTION, baseRef, branch: BRANCH };
    const good = { ...request, repo: compatible.repo, base: compatible.base };
    const bad = { ...request, repo: incompatible.repo, base: incompatible.base };
    const strict = localEnvironment(client, { dataDir, driver: "jj" });
    await expect(strict.prepare(bad)).rejects.toThrow("jj requires a bare SHA-1 mirror with file-based refs");
    const jj = await environment.prepare(good);
    expect(jj.driver).toBe("jj");
    const worktree = await environment.prepare(bad);
    expect(worktree.driver).toBe("worktree");
    expect(readFileSync(join(worktree.path, "a.txt"), "utf8")).toBe("base\n");
  },
  REPOSITORY_TIMEOUT_MS,
);

test("invalid workspace metadata cannot direct cleanup to an unrelated directory", async () => {
  const remote = await startRemote();
  const { settings, environment, prepare } = await startMachine(remote, "worktree");
  const workspace = await prepare();
  const path = join(remote.dir, "unrelated");
  mkdirSync(path);
  writeFileSync(join(path, "keep"), "valuable");
  const record = join(executionFolder(settings.dataDir, EXECUTION), "workspace.json");
  for (const invalid of [{ baseSha: "not-a-commit" }, { path }, { repoPath: path }]) {
    writeFileSync(record, JSON.stringify({ repo: remote.repo, workspace: { ...workspace, ...invalid } }));
    await expect(environment.destroy(EXECUTION)).rejects.toThrow("workspace record");
    expect(readFileSync(join(path, "keep"), "utf8")).toBe("valuable");
    expect(existsSync(record)).toBe(true);
  }
});

test.each(DRIVERS)(
  "work of %s is published by a worker with %s, as it is",
  async (driver, other) => {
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
  },
  REPOSITORY_TIMEOUT_MS,
);

test.each(["jj", "worktree"] as const)(
  "what a publishing agent has spoiled is seen, and undone (%s)",
  async (driver) => {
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
  },
  REPOSITORY_TIMEOUT_MS,
);

test(
  "concurrent jj reset and facts preserve work on both branches of one mirror",
  async () => {
    const remote = await startRemote();
    const { environment, prepare } = await startMachine(remote, "jj");
    const { path, repoPath } = await prepare();
    const second = executionId("01950000-0000-7000-8000-000000000002");
    const branch = branchName("second");
    const other = await environment.prepare({ execution: second, repo: remote.repo, base: remote.base, baseRef: gitRef("main"), branch });

    writeFileSync(join(path, "saved.txt"), "saved\n");
    const { ref } = await environment.snapshot(EXECUTION);
    writeFileSync(join(path, "spoiled.txt"), "spoiled\n");
    commit("jj", path, "Spoiled");

    writeFileSync(join(other.path, "second.txt"), "second\n");
    command(other.path, "jj", "commit", "--message=Second");
    const head = commitId(command(other.path, "jj", "log", "--no-graph", "-r", "@-", "-T", "commit_id"));
    command(workspaceHub(other.path), "jj", "bookmark", "set", branch, "-r", head);
    expect(command(repoPath, "git", "rev-parse", branch)).toBe(remote.base);

    const [, facts] = await Promise.all([environment.reset(EXECUTION, ref), environment.facts(second)]);
    expect(facts).toMatchObject({ ...CLEAN, branchTip: head, head: { commit: head, message: "Second", isDescendantOfBase: true } });
    expect(command(repoPath, "git", "rev-parse", BRANCH)).toBe(remote.base);
    expect(readFileSync(join(path, "saved.txt"), "utf8")).toBe("saved\n");
    expect(existsSync(join(path, "spoiled.txt"))).toBe(false);
    expect(command(repoPath, "git", "show", `${branch}:second.txt`)).toBe("second");
  },
  REPOSITORY_TIMEOUT_MS,
);

test.each(["jj", "worktree"] as const)(
  "a competing push is refused, fetched and merged (%s)",
  async (driver) => {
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
  },
  30_000,
);

test.each(["jj", "worktree"] as const)(
  "a workspace whose creation was interrupted is made again (%s)",
  async (driver) => {
    const remote = await startRemote();
    const { prepare } = await startMachine(remote, driver);
    const { path, repoPath } = await prepare();
    // Git keeps the worktree that it was making locked.
    if (driver === "worktree") command(repoPath, "git", "worktree", "lock", path);
    writeFileSync(join(path, "partial"), "x");
    await prepare();
    expect([existsSync(join(path, "partial")), readFileSync(join(path, "a.txt"), "utf8")]).toEqual([false, "base\n"]);
  },
  REPOSITORY_TIMEOUT_MS,
);

test("a push that is stopped does not reach the branch, and leaves no process", async () => {
  const remote = await startRemote();
  const { repo, base } = remote;
  const { repository } = await startMachine(remote, "worktree");
  const held = Promise.withResolvers<number>();
  let reported = "";
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: (_socket, bytes) => {
        reported += bytes.toString();
      },
      end: () => held.resolve(Number(reported)),
    },
  });
  undo.push(() => server.stop(true));
  const hold = `
    require("node:fs").watch(".", () => {});
    require("node:net").connect(${server.port}, "127.0.0.1").end(String(process.pid));
  `;
  const bun = process.execPath.replaceAll("\\", "/");
  writeFileSync(join(remote.origin, "hooks/pre-receive"), `#!/bin/sh\nexec '${bun}' -e '${hold}'\n`, { mode: 0o755 });
  const lost = new AbortController();
  const push = repository.push({ repo, branch: BRANCH, commit: base, work: null }, lost.signal);
  try {
    const pid = await Promise.race([
      held.promise,
      push.then((result) => {
        throw new Error(`the push returned ${result} before the hook started`);
      }),
    ]);
    expect(isRunning(pid)).toBe(true);
    lost.abort(new Error("the lease ran out"));
    await expect(push).rejects.toThrow("the lease ran out");
    expect(isRunning(pid)).toBe(false);
    expect(remote.tip()).toBe("");
  } finally {
    lost.abort();
    await Promise.allSettled([push]);
  }
}, 10_000);

test(
  "a revision is a branch, a tag or a commit, and no expression",
  async () => {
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
  },
  REPOSITORY_TIMEOUT_MS,
);

/** A machine whose agent is this program, and a run of it that has said its first word. */
async function startAgent(program: string, prompt = "Do it") {
  const remote = await startRemote();
  const windows = process.platform === "win32";
  const agent = join(remote.dir, windows ? "agent.cmd" : "agent");
  if (windows) {
    const script = join(remote.dir, "agent.js");
    writeFileSync(script, program);
    writeFileSync(agent, `@"${process.execPath}" "${script}"\r\n`);
  } else {
    writeFileSync(agent, `#!${process.execPath}\n${program}\n`, { mode: 0o755 });
  }
  const { client, settings, environment, prepare } = await startMachine(remote, "worktree", "machine", agent);
  const { path } = await prepare();
  const request: JobRun = { role: "job", execution: EXECUTION, agent: "claude", prompt };
  const ref = await environment.reserve(request);
  undo.push(() => environment.stop(ref));
  const events = environment.begin(ref)[Symbol.asyncIterator]();
  const { value } = await events.next();
  const said: AgentEvent | undefined = value;
  if (said?.type !== "message") throw new Error("expected a message");
  return { client, settings, environment, path, ref, events, said: said.text };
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
  expect(JSON.parse(said)).toEqual([realpathSync(path), EXECUTION, path, "Do it"]);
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

test("an owned child can stop without usable identity metadata", async () => {
  const { client, settings, environment, ref, events, said } = await startAgent(`${SAY} say(process.pid); process.stdin.resume();`);
  const db = drizzle(client);
  const run = localRunRef(ref);
  const identity = recordedProcess(db, settings.dataDir, run);
  if (!identity) throw new Error("the agent has no recorded process");
  const runs = join(executionFolder(settings.dataDir, EXECUTION), "runs");
  const legacy = join(runs, `${run.id}.json`);
  forgetProcess(db, settings.dataDir, run);
  mkdirSync(runs, { recursive: true });
  writeFileSync(legacy, "{");
  try {
    await environment.stop(ref);
    expect(isAlive(Number(said))).toBe(false);
    expect((await events.next()).done).toBe(true);
    expect(existsSync(legacy)).toBe(false);
  } finally {
    if (existsSync(legacy)) {
      rmSync(legacy);
      rememberProcess(db, run, identity);
    }
  }
});

test("legacy process records require safe IDs and both start times", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-process-record-"));
  undo.push(() => rm(dataDir, { recursive: true, force: true }));
  const db = drizzle(openTestDatabase(dataDir));
  const ref = localRunRef(runRef(`${EXECUTION}/job/legacy`));
  const runs = join(executionFolder(dataDir, EXECUTION), "runs");
  const file = join(runs, "legacy.json");
  mkdirSync(runs, { recursive: true });
  expect(recordedProcess(db, dataDir, ref)).toBeNull();
  const identity = { pid: 6000, group: null, start: 120, startSinceBoot: null };
  for (const invalid of [
    null,
    { pid: 6000, group: null, start: 120 },
    { ...identity, pid: -1 },
    { ...identity, group: "6000" },
    { ...identity, startSinceBoot: 0.5 },
  ]) {
    writeFileSync(file, JSON.stringify(invalid));
    expect(() => recordedProcess(db, dataDir, ref)).toThrow("invalid process identity");
  }
  writeFileSync(file, JSON.stringify(identity));
  expect(recordedProcess(db, dataDir, ref)).toEqual(identity);
});

test("malformed local refs cannot read or remove process and session files", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-run-ref-"));
  undo.push(() => rm(dataDir, { recursive: true, force: true }));
  const environment = localEnvironment(openTestDatabase(dataDir), { dataDir });
  const legacy = join(executionFolder(dataDir, EXECUTION), "runs", "legacy.json");
  await Bun.write(legacy, "{");
  for (const path of ["job", "job/", "job/legacy/extra", "unknown/legacy", "job/..\\legacy"]) {
    const ref = runRef(`${EXECUTION}/${path}`);
    await expect(environment.begin(ref)[Symbol.asyncIterator]().next()).rejects.toThrow("invalid local run reference");
    await expect(environment.lastWrite(ref)).rejects.toThrow("invalid local run reference");
    await expect(environment.abort(ref)).rejects.toThrow("invalid local run reference");
    await expect(environment.stop(ref)).rejects.toThrow("invalid local run reference");
  }
  expect(readFileSync(legacy, "utf8")).toBe("{");
});

test("native transcript reads reject invalid session metadata before scanning files", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "nirvana-session-record-"));
  undo.push(() => rm(dataDir, { recursive: true, force: true }));
  const environment = localEnvironment(openTestDatabase(dataDir), { dataDir });
  const directory = join(executionFolder(dataDir, EXECUTION), "sessions");
  mkdirSync(directory, { recursive: true });
  const session = { agent: "claude", directory, session: "safe-id" };
  const record = join(directory, "job.json");
  await expect(environment.transcript(EXECUTION, null)).resolves.toEqual([]);
  for (const invalid of [null, { ...session, agent: "custom" }, { ...session, directory: 42 }, { ...session, session: "../outside" }]) {
    writeFileSync(record, JSON.stringify(invalid));
    await expect(environment.transcript(EXECUTION, null)).rejects.toThrow("native session record");
  }
  writeFileSync(record, JSON.stringify(session));
  writeFileSync(join(directory, "safe-id.jsonl"), "transcript");
  expect((await environment.transcript(EXECUTION, null)).map(({ path }) => path)).toEqual(["safe-id.jsonl"]);
});

test("what an agent has left behind ends with its run, also when another worker process stops it", async () => {
  const program = `${SAY}
const stray = Bun.spawn([process.execPath, "-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], detached: true });
stray.unref();
say(process.pid + " " + stray.pid);
process.stdin.resume();`;
  const { settings, ref, said, events } = await startAgent(program);
  const pids = said.split(" ").map(Number);
  expect(pids.every(isRunning)).toBe(true);
  // It has only what is on the disk.
  using recovered = openDatabase(settings.dataDir);
  const db = drizzle(recovered);
  const run = localRunRef(ref);
  const identity = recordedProcess(db, settings.dataDir, run);
  if (!identity) throw new Error("the agent has no recorded process");
  await localEnvironment(recovered, settings).stop(ref);
  expect([identity.pid, ...pids].filter(isRunning)).toEqual([]);
  expect(recordedProcess(db, settings.dataDir, run)).toBeNull();
  expect((await events.next()).done).toBe(true);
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

function completion(delta: object, finish: "stop" | "tool_calls"): Response {
  const chunk = { id: "local-response", object: "chat.completion.chunk", model: "m1", created: 1 };
  const content = { ...chunk, choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] };
  const end = {
    ...chunk,
    choices: [{ index: 0, delta: {}, finish_reason: finish }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  };
  return new Response(`data: ${JSON.stringify(content)}\n\ndata: ${JSON.stringify(end)}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function callTool(name: string, args: object): Response {
  const tool_calls = [{ index: 0, id: "call_local", type: "function", function: { name, arguments: JSON.stringify(args) } }];
  return completion({ tool_calls }, "tool_calls");
}

async function piEndpoint(root: string, reply: (body: string) => Response, provider = "offline", model = "m1") {
  const agentDir = join(root, "pi");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      return reply(await request.text());
    },
  });
  const before = process.env.PI_CODING_AGENT_DIR;
  undo.push(() => {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
    server.stop(true);
  });
  await Bun.write(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        [provider]: {
          baseUrl: `${server.url.origin}/v1`,
          api: "openai-completions",
          apiKey: "offline",
          models: [{ id: model }],
        },
      },
    }),
  );
  process.env.PI_CODING_AGENT_DIR = agentDir;
}

test("SDK child preserves Pi questions and replies across a hung run and another workspace", async () => {
  const remote = await startRemote();
  const posted = Promise.withResolvers<string>();
  const questions = [{ text: "Which clock?\nTime zone?", options: ["UTC\n24-hour", "Local"] }, { text: "Enable logs?" }];
  let stage: "question" | "hang" | "complete" = "question";
  const apiRequests: string[] = [];
  await piEndpoint(remote.dir, (body) => {
    apiRequests.push(body);
    if (stage === "question") return callTool("ask_owner", { questions });
    if (stage === "complete") return completion({ content: "continued" }, "stop");
    posted.resolve(body);
    return new Response(new ReadableStream<Uint8Array>(), { headers: { "content-type": "text/event-stream" } });
  });
  const run: JobRun = { execution: EXECUTION, role: "job", agent: "pi", prompt: "Initial task", model: "offline/m1" };
  const source = await startMachine(remote, "worktree", "source", null);
  await source.prepare();
  const ref = await source.environment.reserve(run);
  undo.push(() => source.environment.stop(ref));
  const first = await Array.fromAsync(source.environment.begin(ref));
  const started = first.find((e) => e.type === "status" && e.status === "session_started");
  const asked = first.at(-1);
  if (started?.status !== "session_started" || asked?.type !== "question") throw new Error(JSON.stringify(first));
  expect(asked.questions).toEqual(questions);
  expect(renderQuestions(asked.questions)).toBe("Which clock?\n  Time zone?\n- UTC\n  24-hour\n- Local\n\nEnable logs?");
  await source.environment.stop(ref);
  const saved = await source.environment.transcript(EXECUTION, started.session_id);
  const target = await startMachine(remote, "worktree", "target", null);
  await target.prepare();
  await target.environment.restoreSession(
    EXECUTION,
    (async function* () {
      for (const { path, content } of saved) yield { path, parts: content.open() };
    })(),
  );
  const resumed = {
    ...run,
    session: started.session_id,
    reply: {
      question_id: asked.question_id,
      reply_id: commentId("01950000-0000-7000-8000-000000000002"),
      text: "owner-answer-receipt",
    },
  };
  stage = "hang";
  const hanging = await target.environment.reserve({ ...resumed, steer: "avoid the hung tool" });
  undo.push(() => target.environment.stop(hanging));
  const waiting = Array.fromAsync(target.environment.begin(hanging));
  const request = await Promise.race([
    posted.promise,
    waiting.then((events) => {
      throw new Error(JSON.stringify(events));
    }),
  ]);
  expect(request).toContain("Initial task");
  expect(request).toContain("owner-answer-receipt");
  expect(request).toContain("avoid the hung tool");
  expect(await target.environment.lastWrite(hanging)).toBeGreaterThan(0);
  const duringHang = await target.environment.transcript(EXECUTION, started.session_id);
  expect(duringHang).toHaveLength(1);
  const [native] = duringHang;
  expect(Buffer.concat(await Array.fromAsync(native?.content.open() ?? [])).toString()).toContain("owner-answer-receipt");
  await target.environment.abort(hanging);
  expect((await waiting).at(-1)).toEqual({ type: "result", outcome: "aborted", summary: "aborted" });
  await target.environment.stop(hanging);

  stage = "complete";
  const retry = await target.environment.reserve(resumed);
  undo.push(() => target.environment.stop(retry));
  const second = await Array.fromAsync(target.environment.begin(retry));
  expect(second.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "continued" });
  expect(apiRequests.at(-1)?.match(/owner-answer-receipt/gu)).toHaveLength(1);
}, 30_000);

test.each(["worktree", "jj"] as const)(
  "SDK publisher only reads or commits on %s and adds the held work's trailer",
  async (driver) => {
    const remote = await startRemote();
    const work = executionId("01950000-0000-7000-8000-000000000003");
    const requests: string[] = [];
    await piEndpoint(
      remote.dir,
      (body) => {
        requests.push(body);
        if (requests.length === 1) return callTool("version_control", { operation: "commit", message: "Describe work\n\nChecked locally" });
        return completion({ content: "done" }, "stop");
      },
      "openai-codex",
      "gpt-6.2-sol",
    );
    const { environment, prepare } = await startMachine(remote, driver, driver, null);
    const { path } = await prepare();
    writeFileSync(join(path, "a.txt"), "keep this work\n");
    writeFileSync(join(path, "bunfig.toml"), 'preload = ["./start.ts"]\n');
    writeFileSync(join(path, "start.ts"), 'await Bun.write("preload-ran.txt", "ran");\n');
    const request: PublishingRun = {
      execution: EXECUTION,
      role: "publishing",
      agent: "pi",
      prompt: "Commit changes",
      branch: BRANCH,
      workExecution: work,
    };
    const ref = await environment.reserve(request);
    undo.push(() => environment.stop(ref));
    const events = await Array.fromAsync(environment.begin(ref));
    expect(events.find((e) => e.type === "tool_result")?.output).toMatch(/^Committed:/u);
    expect(existsSync(join(path, "preload-ran.txt"))).toBe(false);
    expect(events.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "done" });
    const received: { tools: { function: { name: string } }[] } = JSON.parse(requests[0] ?? "{}");
    expect(received.tools.map(({ function: { name } }) => name).sort()).toEqual(["find", "grep", "ls", "read", "version_control"]);
    const facts = await environment.facts(EXECUTION);
    expect(facts).toMatchObject({
      ...CLEAN,
      head: { message: `Describe work\n\nChecked locally\n\nNirvana-Execution: ${work}` },
    });
    expect(facts.head?.commit ?? null).toBe(facts.branchTip);
  },
  REPOSITORY_TIMEOUT_MS,
);

test("SDK Claude child reports invalid thinking effort without opening a model session", async () => {
  const { environment, prepare } = await startMachine(await startRemote(), "worktree", "claude", null);
  await prepare();
  const ref = await environment.reserve({
    execution: EXECUTION,
    role: "job",
    agent: "claude",
    prompt: "Do not make a model request",
    model: "claude-sonnet-4-6",
    thinkingEffort: "invalid",
  });
  undo.push(() => environment.stop(ref));
  expect(await Array.fromAsync(environment.begin(ref))).toEqual([
    {
      type: "result",
      outcome: "error",
      error: 'claude model "claude-sonnet-4-6": thinking_effort "invalid" is not recognized by claude',
    },
  ]);
});

test(
  "SDK Claude child streams a real SDK turn and makes its transcript portable",
  async () => {
    const remote = await startRemote();
    const model = "claude-sonnet-4-6";
    const prompts: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const path = new URL(request.url).pathname;
        if (path.endsWith("/count_tokens")) return Response.json({ input_tokens: 4 });
        if (!path.endsWith("/messages")) return Response.json({});
        prompts.push(await request.text());
        const text = "Claude via loopback";
        const usage = { input_tokens: 4, output_tokens: 0 };
        const frames = [
          {
            type: "message_start",
            message: {
              type: "message",
              id: "msg_local",
              role: "assistant",
              model,
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage,
            },
          },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
          { type: "message_stop" },
        ];
        return new Response(frames.map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(""), {
          headers: { "content-type": "text/event-stream" },
        });
      },
    });
    const isolated = {
      HOME: join(remote.dir, "claude-home"),
      CLAUDE_CONFIG_DIR: join(remote.dir, "claude-home", ".claude"),
      ANTHROPIC_BASE_URL: server.url.origin,
      ANTHROPIC_AUTH_TOKEN: "local-only",
      ANTHROPIC_API_KEY: "",
      CLAUDE_CODE_OAUTH_TOKEN: "",
    };
    const previous = Object.keys(isolated).map((name) => [name, process.env[name]] as const);
    undo.push(() => {
      server.stop(true);
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    });
    mkdirSync(isolated.CLAUDE_CONFIG_DIR, { recursive: true });
    Object.assign(process.env, isolated);
    const from = await startMachine(remote, "worktree", "claude-source", null);
    const to = await startMachine(remote, "worktree", "claude-target", null);
    await from.prepare();
    await to.prepare();
    const job: JobRun = {
      execution: EXECUTION,
      role: "job",
      agent: "claude",
      prompt: "remember-me-for-claude",
      model,
      thinkingEffort: "low",
    };
    const ref = await from.environment.reserve(job);
    undo.push(() => from.environment.stop(ref));
    const events = await Array.fromAsync(from.environment.begin(ref));
    expect(events.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "Claude via loopback" });
    const started = events.find((event) => event.type === "status" && event.status === "session_started");
    if (started?.status !== "session_started") throw new Error("Claude did not publish a session id");
    await from.environment.stop(ref);
    const saved = await from.environment.transcript(EXECUTION, started.session_id);
    const binaryPath = `${started.session_id}/tool-results/call 1.bin`;
    const binaryBytes = Uint8Array.of(0, 1, 0xff, 0xfe, 0xc3, 13, 10, 13, 10, 0x80);
    await to.environment.restoreSession(
      EXECUTION,
      (async function* () {
        for (const { path, content } of saved) yield { path, parts: content.open() };
        yield {
          path: binaryPath,
          parts: (async function* () {
            yield binaryBytes;
          })(),
        };
      })(),
    );
    const resume = await to.environment.reserve({ ...job, session: started.session_id, steer: "resume-claude-from-checkpoint" });
    undo.push(() => to.environment.stop(resume));
    const resumed = await Array.fromAsync(to.environment.begin(resume));
    expect(resumed.at(-1)).toEqual({ type: "result", outcome: "completed", summary: "Claude via loopback" });
    const carried = prompts.find((body) => body.includes("resume-claude-from-checkpoint"));
    expect(carried).toContain("remember-me-for-claude");
    expect(carried).toContain("Claude via loopback");
    const continued = await to.environment.transcript(EXECUTION, started.session_id);
    const preserved = continued.find((entry) => entry.path === binaryPath);
    expect(preserved).toBeDefined();
    const actualBytes = preserved ? Buffer.concat(await Array.fromAsync(preserved.content.open())) : Buffer.alloc(0);
    expect(actualBytes.toString("hex")).toBe(Buffer.from(binaryBytes).toString("hex"));
  },
  REPOSITORY_TIMEOUT_MS,
);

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
