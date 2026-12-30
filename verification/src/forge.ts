import { pullRequestIdentity, pullRequestUrl } from "@nirvana/wire";
import type { BranchName, CommitId, ForgeFault, ForgeMethod, Params, PullRequest, PullRequestUrl, RepositoryUrl } from "@nirvana/wire";
import type { Forge } from "@nirvana/worker";
import type { Remote } from "./commits.ts";

export interface SeedPullRequest extends Partial<Omit<PullRequest, "url">> {
  readonly url?: PullRequestUrl;
  readonly repo: RepositoryUrl;
  readonly branch: BranchName;
  readonly base: BranchName;
  readonly commit: CommitId;
}

export type ForgeCall = { [M in ForgeMethod]: { readonly method: M; readonly params: Params<M> } }[ForgeMethod];

interface Entry {
  readonly repo: RepositoryUrl;
  pr: PullRequest;
}

const perMethod = <T>(): Record<ForgeMethod, T[]> => ({
  forge_find_pr: [],
  forge_read_pr: [],
  forge_create_pr: [],
  forge_update_pr: [],
});

/** The pull requests that there are. It does single operations on them, or fails them when the test says so. */
export class PullRequests {
  readonly #remote: Remote;
  readonly #entries = new Map<string, Entry>();
  /** Those that were refused included. */
  readonly calls: ForgeCall[] = [];
  readonly #faults: ForgeFault[] = [];
  readonly #alterations = perMethod<Partial<PullRequest>>();
  readonly #holds = perMethod<Promise<null>>();

  constructor(remote: Remote) {
    this.#remote = remote;
  }

  /** The next call of the method is refused, and changes nothing. */
  failNext(fault: ForgeFault): void {
    this.#faults.push(fault);
  }

  /** The next pull request that the method returns differs from the real one, which stays as it is. */
  alterNext(method: ForgeMethod, changes: Partial<PullRequest>): void {
    this.#alterations[method].push(changes);
  }

  /** The next pull request that the method returns arrives when `until` settles. */
  holdNext(method: ForgeMethod, until: Promise<null>): void {
    this.#holds[method].push(until);
  }

  /** Adds a pull request: by default an open one that is ready for review. */
  seed({ repo, url = pullRequestUrl(`https://forge.test/pulls/${this.#entries.size + 1}`), ...fields }: SeedPullRequest): PullRequestUrl {
    this.#entries.set(pullRequestIdentity(url), { repo, pr: { url, open: true, draft: false, body: "", is_from_fork: false, ...fields } });
    return url;
  }

  close(url: PullRequestUrl): void {
    const entry = this.#known(url);
    entry.pr = { ...entry.pr, open: false };
  }

  pullRequest(url: PullRequestUrl): PullRequest {
    return this.#current(this.#known(url));
  }

  #known(url: PullRequestUrl): Entry {
    const entry = this.#entries.get(pullRequestIdentity(url));
    if (!entry) throw new Error("not_found");
    return entry;
  }

  #openFor(repo: RepositoryUrl, branch: BranchName, base?: BranchName): Entry | undefined {
    for (const entry of this.#entries.values()) {
      const { pr } = entry;
      if (entry.repo === repo && pr.branch === branch && pr.open && !pr.is_from_fork && (base === undefined || pr.base === base)) {
        return entry;
      }
    }
  }

  /** An open pull request follows its branch, unless the branch is in a fork. */
  #current(entry: Entry): PullRequest {
    const head = entry.pr.open && !entry.pr.is_from_fork ? this.#remote.tip(entry.pr.branch) : null;
    if (head) entry.pr = { ...entry.pr, commit: head };
    return entry.pr;
  }

  #begin(call: ForgeCall): void {
    this.calls.push(call);
    const index = this.#faults.findIndex(({ method }) => method === call.method);
    for (const { reason } of index === -1 ? [] : this.#faults.splice(index, 1)) throw new Error(reason);
  }

  async #returned(method: ForgeMethod, entry: Entry, signal: AbortSignal): Promise<PullRequest> {
    const pr = this.#current(entry);
    const hold = this.#holds[method].shift();
    if (hold) await unlessEnded(hold, signal);
    return { ...pr, ...this.#alterations[method].shift() };
  }

  readonly provider: Forge = {
    create: async (params, signal) => {
      this.#begin({ method: "forge_create_pr", params });
      const { repo, branch, base, body, draft } = params;
      if (repo !== this.#remote.url || !this.#remote.tip(base)) throw new Error("missing repository or base branch");
      const commit = this.#remote.tip(branch);
      if (commit === null) throw new Error(`the branch ${branch} does not exist`);
      if (this.#openFor(repo, branch, base)) return { kind: "refused", reason: "already_open" };
      const url = this.seed({ repo, branch, base, body, draft, commit });
      return { kind: "created", pr: await this.#returned("forge_create_pr", this.#known(url), signal) };
    },
    find: async ({ repo, branch, base }, signal) => {
      this.#begin({ method: "forge_find_pr", params: { repo, branch } });
      const entry = this.#openFor(repo, branch, base);
      return entry ? this.#returned("forge_find_pr", entry, signal) : null;
    },
    read: async ({ repo, url }, signal) => {
      this.#begin({ method: "forge_read_pr", params: { url } });
      const entry = this.#known(url);
      if (entry.repo !== repo) throw new Error("the pull request is not in the job repository");
      return this.#returned("forge_read_pr", entry, signal);
    },
    update: async (params, signal) => {
      this.#begin({ method: "forge_update_pr", params });
      const entry = this.#known(params.url);
      if (!entry.pr.open) throw new Error("the pull request is closed");
      const { body = entry.pr.body, draft = entry.pr.draft } = params;
      entry.pr = { ...entry.pr, body, draft };
      return this.#returned("forge_update_pr", entry, signal);
    },
  };
}

/** Settles as the promise does, or rejects with the reason of the signal when that ends it first. */
export async function unlessEnded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const { promise: ended, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  signal.addEventListener("abort", onAbort);
  try {
    return await Promise.race([promise, ended]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
