import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { branchName, commitId, repositoryUrl } from "@nirvana/wire";
import type { BranchName, CommitId, ExecutionId, GitRef, RepositoryUrl } from "@nirvana/wire";
import { git, gitBytes, runGit } from "./git.ts";

const MAIN = "main";

export type FileContents = Readonly<Record<string, string | Uint8Array>>;

export interface BranchChange {
  readonly message: string;
  readonly files?: FileContents;
  readonly deletes?: readonly string[];
}

export interface RemoteCommit {
  readonly id: CommitId;
  readonly parents: readonly CommitId[];
  readonly author: string;
  readonly subject: string;
  readonly message: string;
  /** The values of its `Nirvana-Execution` trailers, as they are written. */
  readonly executions: readonly string[];
}

export interface BundleClaim {
  readonly bundle: Uint8Array;
  readonly base: CommitId;
  readonly branch: BranchName;
  readonly tip: CommitId;
}

const encoder = new TextEncoder();
const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");

/** A path of a fast-import command, which ends at the end of the line. */
function importPath(path: string): string {
  if (/["\n]/u.test(path)) throw new Error(`a path with a quote or a line break is not supported: ${path}`);
  return path;
}

/** The commits that `git bundle verify` names as required. */
function declaredPrerequisites(verified: string): string[] {
  const [, required = ""] = verified.split(/^The bundle requires .*\n/mu);
  const [list = ""] = required.split(/^The bundle /mu);
  return lines(list).map((line) => line.replace(/ .*$/u, ""));
}

/** The commits in the packs of a repository, without its loose objects. */
async function packedCommits(repo: string): Promise<string[]> {
  const packs = join(repo, "objects/pack");
  const commits: string[] = [];
  for await (const name of new Bun.Glob("*.idx").scan(packs)) {
    const index = await git(repo, ["show-index"], await Bun.file(join(packs, name)).bytes());
    const ids = lines(index).map((line) => line.split(" ")[1]);
    const types = await git(repo, ["cat-file", "--batch-check=%(objecttype) %(objectname)"], encoder.encode(`${ids.join("\n")}\n`));
    for (const line of lines(types)) if (line.startsWith("commit ")) commits.push(line.slice("commit ".length));
  }
  return commits;
}

const dataCommand = (bytes: Uint8Array): Uint8Array =>
  Buffer.concat([encoder.encode(`data ${bytes.length}\n`), bytes, encoder.encode("\n")]);

/** A bare repository on disk that stands in for the forge's Git remote. */
export class GitRemote {
  readonly url: RepositoryUrl;
  readonly #dir: string;
  readonly #repo: string;

  private constructor(dir: string) {
    this.#dir = dir;
    this.#repo = join(dir, "remote.git");
    this.url = repositoryUrl(pathToFileURL(this.#repo).href);
  }

  /** `dir` belongs to the caller, who also removes it. */
  static async create(dir: string): Promise<GitRemote> {
    await mkdir(dir, { recursive: true });
    const remote = new GitRemote(dir);
    await git(dir, ["init", "--quiet", "--bare", "-b", MAIN, remote.#repo]);
    // A push of another process would otherwise start maintenance here, which outlives the push.
    await git(remote.#repo, ["config", "receive.autogc", "false"]);
    // A base is often not the tip of a branch, and a client may use a protocol in which the server has to allow that.
    await git(remote.#repo, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    return remote;
  }

  /** The first commit of `main`. */
  async seed(files: FileContents): Promise<CommitId> {
    return this.#commit(branchName(MAIN), null, { message: "Seed", files });
  }

  /** Adds a commit to a branch, as someone else who pushes to it. A new branch starts at `main`. */
  async pushCommit(branch: BranchName, change: BranchChange): Promise<CommitId> {
    const parent = (await this.tip(branch)) ?? (await this.tip(branchName(MAIN)));
    if (parent === null) throw new Error("the remote has no commit yet: seed it first");
    return this.#commit(branch, parent, change);
  }

  /** A shell script that git runs in the repository, such as `pre-receive`. */
  async installHook(name: string, script: string): Promise<void> {
    // Who pushes to a local repository runs its hooks, with a configuration that may name other ones.
    await git(this.#repo, ["config", "core.hooksPath", join(this.#repo, "hooks")]);
    await writeFile(join(this.#repo, "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }

  async tip(branch: BranchName): Promise<CommitId | null> {
    const { code, stdout } = await runGit(this.#repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return code === 0 ? commitId(new TextDecoder().decode(stdout).trim()) : null;
  }

  async branches(): Promise<BranchName[]> {
    return lines(await git(this.#repo, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"])).map(branchName);
  }

  /** The commits that a branch or a commit contains. A commit always comes before its parents. */
  async commits(ref: GitRef | BranchName | CommitId): Promise<RemoteCommit[]> {
    // A comma or a line break in the value must not end it: what is left could be an execution id.
    const trailers = "%(trailers:key=Nirvana-Execution,valueonly,unfold,separator=%x1f)";
    const format = `--format=tformat:%H%n%P%n%an <%ae>%n%s%n${trailers}%n%B`;
    const log = await git(this.#repo, ["log", "-z", "--topo-order", format, "--end-of-options", ref]);
    return log
      .split("\0")
      .filter((entry) => entry !== "")
      .map((entry) => {
        const [id = "", parents = "", author = "", subject = "", executions = "", ...message] = entry.split("\n");
        return {
          id: commitId(id),
          parents: parents.split(" ").filter(Boolean).map(commitId),
          author,
          subject,
          message: message.join("\n"),
          executions: executions.split("\u001f").filter(Boolean),
        };
      });
  }

  /** The newest commit by ancestry that carries the trailer of this execution. */
  async newestCommitOf(branch: BranchName, execution: ExecutionId): Promise<RemoteCommit | null> {
    const commits = await this.commits(branch);
    return commits.find((commit) => commit.executions.includes(execution)) ?? null;
  }

  /** Null when the ref has no such file. */
  async readFile(ref: GitRef | BranchName | CommitId, path: string): Promise<Uint8Array | null> {
    const entry = await git(this.#repo, ["ls-tree", "--format=%(objecttype) %(objectname)", ref, "--", path]);
    const [type, object = ""] = entry.split(" ");
    return type === "blob" ? gitBytes(this.#repo, ["cat-file", "blob", object]) : null;
  }

  /**
   * Imports a bundle into a new repository that holds only the base commit. Throws unless it gives exactly the branch
   * with this tip, declares the base as its only prerequisite, and holds the commits `<base>..<branch>` and no others.
   * Returns these commits, the oldest first.
   */
  async verifyBundle({ bundle, base, branch, tip }: BundleClaim): Promise<CommitId[]> {
    const dir = await mkdtemp(join(this.#dir, "bundle-"));
    try {
      const repo = join(dir, "repo.git");
      const file = join(dir, "workspace.bundle");
      const ref = `refs/heads/${branch}`;
      await Bun.write(file, bundle);
      await git(dir, ["init", "--quiet", "--bare", repo]);
      // The objects of the base stay loose, so that the only pack of the repository is that of the bundle.
      await git(repo, ["-c", "fetch.unpackLimit=1000000000", "fetch", "--quiet", "--depth=1", this.url, base]);
      const verified = await git(repo, ["bundle", "verify", file]);
      const heads = await git(repo, ["bundle", "list-heads", file]);
      if (heads !== `${tip} ${ref}`) throw new Error(`the bundle holds "${heads}", expected "${tip} ${ref}"`);
      const declared = declaredPrerequisites(verified);
      if (declared.join() !== base) {
        throw new Error(`the bundle does not declare ${base} as its prerequisite, but ${declared.join(", ") || "none"}`);
      }
      await git(repo, ["fetch", "--quiet", file, `${ref}:${ref}`]);
      const ancestry = await runGit(repo, ["merge-base", "--is-ancestor", base, tip]);
      if (ancestry.code !== 0) throw new Error(`${base} is not an ancestor of ${tip} ${ancestry.stderr}`.trim());
      const commits = lines(await git(repo, ["rev-list", "--reverse", "--topo-order", tip, `^${base}`]));
      const others = new Set(await packedCommits(repo)).symmetricDifference(new Set(commits));
      if (others.size > 0) throw new Error(`the bundle holds more than ${base}..${branch}: ${[...others].join(", ")}`);
      return commits.map(commitId);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async #commit(branch: BranchName, parent: CommitId | null, change: BranchChange): Promise<CommitId> {
    const committer = `committer Operator <operator@example.test> ${Math.floor(Date.now() / 1000)} +0000\n`;
    const stream = [encoder.encode(`commit refs/heads/${branch}\n${committer}`), dataCommand(encoder.encode(change.message))];
    if (parent !== null) stream.push(encoder.encode(`from ${parent}\n`));
    for (const path of change.deletes ?? []) stream.push(encoder.encode(`D ${importPath(path)}\n`));
    for (const [path, content] of Object.entries(change.files ?? {})) {
      const bytes = typeof content === "string" ? encoder.encode(content) : content;
      stream.push(encoder.encode(`M 100644 inline ${importPath(path)}\n`), dataCommand(bytes));
    }
    await git(this.#repo, ["fast-import", "--quiet"], Buffer.concat(stream));
    const tip = await this.tip(branch);
    if (tip === null) throw new Error(`the commit on ${branch} was not made`);
    return tip;
  }
}
