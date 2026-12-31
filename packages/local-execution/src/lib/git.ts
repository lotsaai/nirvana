import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { commitId, gitRef } from "@nirvana/wire";
import type { CommitId, ExecutionId, GitRef, RepositoryUrl } from "@nirvana/wire";
import { type CommandOptions, type CommandOutput, run, runChecked } from "./commands.ts";

// Git and jj run with the configuration and identity of the worker's user (docs/design/v0.md, 5.13).

/** Without maintenance in the background, which would outlive the command. A connection that is dead ends. */
const GIT = ["git", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=60"];
/** For what has to be done whatever happens. */
export const NEVER = new AbortController().signal;

/** The bare repository in which this worker keeps the objects of an upstream one, and what a command on it runs for. */
export interface Mirror {
  readonly dataDir: string;
  readonly repo: RepositoryUrl;
  /** Ends the command. */
  readonly signal: AbortSignal;
  /** Whose processes the command belongs to. */
  readonly execution?: ExecutionId;
}

export const mirrorPath = ({ dataDir, repo }: Mirror): string =>
  join(dataDir, "mirrors", `${createHash("sha256").update(repo).digest("hex").slice(0, 32)}.git`);

export const optionsFor = ({ execution, signal }: Mirror, cwd: string): CommandOptions => ({
  cwd,
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...(execution && { NIRVANA_EXECUTION_ID: execution }) },
  signal,
});

export const tryGit = (mirror: Mirror, args: readonly string[], cwd = mirrorPath(mirror)): Promise<CommandOutput> =>
  run([...GIT, ...args], optionsFor(mirror, cwd));

export const git = async (mirror: Mirror, args: readonly string[], cwd = mirrorPath(mirror)): Promise<string> =>
  (await runChecked([...GIT, ...args], optionsFor(mirror, cwd))).toString().trimEnd();

const queues = new Map<string, Promise<null>>();

/** One command at a time changes what the executions share in a mirror. */
export async function exclusively<T>(mirror: Mirror, change: () => Promise<T>): Promise<T> {
  const path = mirrorPath(mirror);
  const previous = queues.get(path);
  const { promise, resolve } = Promise.withResolvers<null>();
  queues.set(path, promise);
  await previous;
  try {
    return await change();
  } finally {
    if (queues.get(path) === promise) queues.delete(path);
    resolve(null);
  }
}

/** The branch as it was upstream when it was last fetched. */
export const upstream = (branch: string): GitRef => gitRef(`refs/remotes/origin/${branch}`);

/** Fetches from upstream, or from a bundle. */
async function fetchInto(mirror: Mirror, source: string, refspecs: readonly string[]): Promise<void> {
  const args = ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source, ...refspecs];
  await exclusively(mirror, () => git(mirror, args));
}

/** Makes the mirror when there is none, and brings it up to date. */
export async function updateMirror(mirror: Mirror): Promise<void> {
  await exclusively(mirror, async () => {
    mkdirSync(mirrorPath(mirror), { recursive: true });
    const setup = { ...mirror, signal: NEVER };
    const { code, stdout } = await tryGit(setup, ["--git-dir=.", "rev-parse", "--is-bare-repository"]);
    if (code !== 0 || stdout.toString().trim() !== "true") await git(setup, ["init", "--quiet", "--bare", "."]);
    const refspecs = ["+refs/heads/*:refs/remotes/origin/*", "+refs/tags/*:refs/tags/*"];
    await git(mirror, ["fetch", "--quiet", "--prune", "--no-write-fetch-head", mirror.repo, ...refspecs]);
  });
}

/** The commit of a full ref name or commit id in the mirror. */
export async function findCommit(mirror: Mirror, name: string): Promise<CommitId | null> {
  const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`];
  const { code, stdout } = await tryGit(mirror, args);
  return code === 0 ? commitId(stdout.toString().trim()) : null;
}

/** Whether the mirror has the commit, which may have to be fetched by its id. */
export async function obtainCommit(mirror: Mirror, commit: CommitId): Promise<boolean> {
  if (await findCommit(mirror, commit)) return true;
  await fetchInto(mirror, mirror.repo, [commit]).catch(() => {});
  // A fetch that was stopped does not say that there is no such commit.
  mirror.signal.throwIfAborted();
  return (await findCommit(mirror, commit)) !== null;
}

export async function isAncestor(mirror: Mirror, ancestor: CommitId, commit: CommitId): Promise<boolean> {
  return (await tryGit(mirror, ["merge-base", "--is-ancestor", ancestor, commit])).code === 0;
}

/** The files that are deleted, or modified, from one tree or commit to another. */
export async function changedFiles(mirror: Mirror, kind: "deleted" | "modified", from: string, to: string): Promise<readonly string[]> {
  const filter = kind === "deleted" ? "D" : "MT";
  const args = ["diff", "--name-only", "--no-renames", `--diff-filter=${filter}`, "-z", from, to];
  return (await git(mirror, args)).split("\0").filter(Boolean);
}

export const messageOf = (mirror: Mirror, commit: CommitId): Promise<string> => git(mirror, ["show", "--no-patch", "--format=%B", commit]);
