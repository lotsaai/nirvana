import { createHash } from "node:crypto";
import { branchName, commitId, repositoryUrl } from "@nirvana/wire";
import type { BranchName, CommitId, ExecutionId, GitRef } from "@nirvana/wire";

export type Files = ReadonlyMap<string, string>;

export interface Commit {
  readonly id: CommitId;
  readonly parents: readonly CommitId[];
  readonly files: Files;
  readonly message: string;
  /** Tells apart two commits that are otherwise the same, as their times do in Git. */
  readonly nonce: number;
}

const idOf = ({ nonce, parents, files, message }: Omit<Commit, "id">): CommitId =>
  commitId(
    createHash("sha1")
      .update(JSON.stringify([nonce, parents, [...files], message]))
      .digest("hex"),
  );

/** The commits that one repository has. Those of another one get here only with all that they contain. */
export class Commits {
  readonly #all = new Map<CommitId, Commit>();

  make(parents: readonly CommitId[], files: Files, message: string): Commit {
    const content = { parents, files: new Map(files), message, nonce: this.#all.size };
    const commit = { id: idOf(content), ...content };
    this.add([commit]);
    return commit;
  }

  has = (id: CommitId): boolean => this.#all.has(id);

  /** Takes over commits, each after its parents. */
  add(commits: readonly Commit[]): void {
    for (const commit of commits) {
      const missing = commit.parents.find((parent) => !this.has(parent));
      if (missing) throw new Error(`the parent ${missing} of ${commit.id} is missing`);
      this.#all.set(commit.id, commit);
    }
  }

  get(id: CommitId): Commit {
    const commit = this.#all.get(id);
    if (!commit) throw new Error(`there is no commit ${id}`);
    return commit;
  }

  /** What the commit contains, each before its parents. */
  history(id: CommitId): readonly Commit[] {
    const seen = new Set<CommitId>();
    const order: Commit[] = [];
    const visit = (next: CommitId): void => {
      if (seen.has(next)) return;
      seen.add(next);
      const commit = this.get(next);
      for (const parent of commit.parents) visit(parent);
      order.push(commit);
    };
    visit(id);
    return order.toReversed();
  }

  isAncestor(ancestor: CommitId, id: CommitId): boolean {
    return this.history(id).some((commit) => commit.id === ancestor);
  }

  mergeBase(one: CommitId, other: CommitId): CommitId {
    const theirs = new Set(this.history(other).map(({ id }) => id));
    const base = this.history(one).find(({ id }) => theirs.has(id));
    if (!base) throw new Error("the commits have nothing in common");
    return base.id;
  }
}

export const deletedPaths = (from: Files, to: Files): string[] => [...from.keys()].filter((path) => !to.has(path));
export const modifiedPaths = (from: Files, to: Files): string[] =>
  [...from].filter(([path, content]) => to.has(path) && to.get(path) !== content).map(([path]) => path);

/** The commits of a branch beyond a base, as bytes. It stands in for a git bundle, and is as opaque to the applications. */
export interface Bundle {
  readonly branch: BranchName;
  readonly base: CommitId;
  readonly tip: CommitId;
  /** The oldest first. */
  readonly commits: readonly Commit[];
}

type BundledCommit = Omit<Commit, "files"> & { readonly files: readonly (readonly [string, string])[] };

export function bundleOf(commits: Commits, branch: BranchName, base: CommitId, tip: CommitId): Uint8Array {
  const known = new Set(commits.history(base).map(({ id }) => id));
  const beyond = commits.history(tip).filter(({ id }) => !known.has(id));
  const content = beyond.toReversed().map((commit): BundledCommit => ({ ...commit, files: [...commit.files] }));
  return new TextEncoder().encode(JSON.stringify({ branch, base, tip, content }));
}

/** Throws when a commit is not what its id says, which depends on every byte of it. */
export function readBundle(bytes: Uint8Array): Bundle {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const { content, ...rest }: Omit<Bundle, "commits"> & { readonly content: readonly BundledCommit[] } = JSON.parse(text);
  const commits = content.map((commit): Commit => ({ ...commit, files: new Map(commit.files) }));
  for (const commit of commits) if (idOf(commit) !== commit.id) throw new Error(`the bundle is damaged: ${commit.id} has another content`);
  return { ...rest, commits };
}

export interface BranchChange {
  readonly message: string;
  readonly files?: Readonly<Record<string, string>>;
  readonly deletes?: readonly string[];
}

const MAIN = branchName("main");

/** The repository upstream, to which everyone pushes. */
export class Remote {
  readonly url = repositoryUrl("https://forge.test/team/repo.git");
  readonly commits = new Commits();
  readonly #branches = new Map<BranchName, CommitId>();
  readonly tags = new Map<string, CommitId>();
  defaultBranch = MAIN;
  /** Refuses every push, as a hook does. */
  isRefusing = false;
  /** Fails everything that a worker asks it for. */
  isGone = false;

  #commit(branch: BranchName, parent: CommitId | null, { message, files = {}, deletes = [] }: BranchChange): CommitId {
    const next = new Map(parent ? this.commits.get(parent).files : []);
    for (const path of deletes) next.delete(path);
    for (const [path, content] of Object.entries(files)) next.set(path, content);
    const { id } = this.commits.make(parent ? [parent] : [], next, message);
    this.#branches.set(branch, id);
    return id;
  }

  seed(files: Readonly<Record<string, string>>): CommitId {
    return this.#commit(this.defaultBranch, null, { message: "Seed", files });
  }

  /** Adds a commit to a branch, as someone else who pushes to it. A new branch starts at the default branch. */
  pushCommit(branch: BranchName, change: BranchChange): CommitId {
    return this.#commit(branch, this.tip(branch) ?? this.tip(this.defaultBranch), change);
  }

  tip(branch: BranchName): CommitId | null {
    return this.#branches.get(branch) ?? null;
  }

  branches(): BranchName[] {
    return [...this.#branches.keys()].toSorted();
  }

  has(commit: CommitId): boolean {
    return [...this.#branches.values(), ...this.tags.values()].some((tip) => this.commits.isAncestor(commit, tip));
  }

  /** Takes the commits that were sent, and moves the branch forward, or says that it holds something else. */
  receive(branch: BranchName, commit: CommitId, sent: readonly Commit[]): "pushed" | "failed" {
    if (this.isGone) throw new Error("the push failed: the repository cannot be reached");
    if (this.isRefusing) return "failed";
    if (!sent.some((c) => c.id === commit) && !this.commits.has(commit)) throw new Error("missing pushed commit");
    for (const item of sent) if (idOf(item) !== item.id) throw new Error("damaged pushed commit");
    this.commits.add(sent);
    const tip = this.tip(branch);
    if (tip && !this.commits.isAncestor(tip, commit)) return "failed";
    this.#branches.set(branch, commit);
    return "pushed";
  }

  #idOf(ref: GitRef | BranchName | CommitId): CommitId {
    const id = this.#branches.get(branchName(ref)) ?? this.tags.get(ref) ?? commitId(ref);
    if (!this.has(id)) throw new Error(`the remote does not have ${ref}`);
    return id;
  }

  /** The commits that a branch or a commit contains, each before its parents. */
  history(ref: BranchName | CommitId) {
    return this.commits.history(this.#idOf(ref)).map(({ id, parents, message }) => ({
      id,
      parents,
      message,
      executions: [...message.matchAll(/^Nirvana-Execution: (?<id>\S+)$/gmu)].map((match) => match.groups?.id ?? ""),
    }));
  }

  newestCommitOf(branch: BranchName, execution: ExecutionId) {
    return this.history(branch).find(({ executions }) => executions.includes(execution)) ?? null;
  }

  readFile(ref: BranchName | CommitId, path: string): string | null {
    return this.commits.get(this.#idOf(ref)).files.get(path) ?? null;
  }

  /** The commits of a bundle, the oldest first. Throws unless it has exactly this tip on this branch, on this base. */
  verifyBundle(claim: {
    readonly bundle: Uint8Array;
    readonly base: CommitId;
    readonly branch: BranchName;
    readonly tip: CommitId;
  }): CommitId[] {
    const { branch, base, tip, commits } = readBundle(claim.bundle);
    if (branch !== claim.branch || base !== claim.base || tip !== claim.tip) throw new Error("the bundle holds something else");
    const known = new Set(this.commits.history(base).map(({ id }) => id));
    const expected = this.commits.history(tip).filter(({ id }) => !known.has(id));
    const ids = commits.map(({ id }) => id);
    if (
      expected
        .map(({ id }) => id)
        .toReversed()
        .join() !== ids.join()
    )
      throw new Error("the bundle does not hold what is beyond its base");
    return ids;
  }
}
