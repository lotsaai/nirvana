import { createWireServer, pullRequestUrl, refuse } from "@nirvana/wire";
import type { BranchName, CommitId, ForgeFault, ForgeMethod, Params, PullRequest, PullRequestUrl, RepositoryUrl } from "@nirvana/wire";
import type { Evidence } from "./evidence.ts";

const FAULT_CODES = { transient_error: -32603, not_found: -32006, already_open: -32020, closed: -32021 } as const;

export interface FakeForgeOptions {
  /** The commit that a branch points at in the Git remote, which the forge shows as the head of a pull request. */
  readonly headOf: (repo: RepositoryUrl, branch: BranchName) => Promise<CommitId | null>;
  readonly evidence: Evidence;
}

export interface SeedPullRequest extends Partial<Omit<PullRequest, "url">> {
  readonly repo: RepositoryUrl;
  readonly branch: BranchName;
  readonly base: BranchName;
  readonly commit: CommitId;
}

export type ForgeCall = { [M in ForgeMethod]: { readonly method: M; readonly params: Params<M> } }[ForgeMethod];

interface Entry {
  readonly repo: RepositoryUrl;
  pr: PullRequest;
  /** The test has set the head, which the branch then does not change. */
  isHeadFixed: boolean;
}

type ReturnedChanges = Partial<PullRequest>;

/** The forge of docs/design/wire-v0.md, 8.2, on a loopback port. */
export class FakeForge {
  readonly #options: FakeForgeOptions;
  readonly #entries = new Map<PullRequestUrl, Entry>();
  readonly #calls: ForgeCall[] = [];
  readonly #faults: ForgeFault[] = [];
  readonly #alterations: Record<ForgeMethod, ReturnedChanges[]> = {
    forge_find_pr: [],
    forge_read_pr: [],
    forge_create_pr: [],
    forge_update_pr: [],
  };
  readonly #holds: Record<ForgeMethod, Promise<null>[]> = {
    forge_find_pr: [],
    forge_read_pr: [],
    forge_create_pr: [],
    forge_update_pr: [],
  };
  readonly #wire = createWireServer<ForgeMethod, null>({
    forge_find_pr: async (params) => {
      this.#begin({ method: "forge_find_pr", params });
      const entry = this.#openPullRequest(params.repo, params.branch);
      if (!entry) return { pr: null };
      const isAltered = this.#alterations.forge_find_pr.length > 0;
      const pr = await this.#returned("forge_find_pr", entry);
      // It can have been closed while its head was read.
      return { pr: entry.pr.open || isAltered ? pr : null };
    },
    forge_read_pr: async (params) => {
      this.#begin({ method: "forge_read_pr", params });
      return { pr: await this.#returned("forge_read_pr", this.#known(params.url)) };
    },
    forge_create_pr: async (params) => {
      this.#begin({ method: "forge_create_pr", params });
      const { repo, branch, base, body, draft } = params;
      const commit = await this.#options.headOf(repo, branch);
      if (commit === null) throw refuse(-32603, `the branch ${branch} does not exist`);
      if (this.#openPullRequest(repo, branch)) throw refuse(-32020);
      const url = this.seed({ repo, branch, base, body, draft, commit });
      return { pr: await this.#returned("forge_create_pr", this.#known(url)) };
    },
    forge_update_pr: async (params) => {
      this.#begin({ method: "forge_update_pr", params });
      const entry = this.#known(params.url);
      if (!entry.pr.open) throw refuse(-32021);
      const { body = entry.pr.body, draft = entry.pr.draft } = params;
      entry.pr = { ...entry.pr, body, draft };
      return { pr: await this.#returned("forge_update_pr", entry) };
    },
  });
  readonly #server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const frame = await request.text();
      this.#trace("received", frame);
      const { text, httpStatus } = await this.#wire.receive(frame, null);
      this.#trace("sent", text);
      return new Response(text, { status: httpStatus, headers: { "Content-Type": "application/json" } });
    },
  });

  constructor(options: FakeForgeOptions) {
    this.#options = options;
  }

  /** The value of NIRVANA_FORGE_RPC_URL. */
  get url(): string {
    return this.#server.url.href;
  }

  /** The valid calls, those that were refused included. */
  get calls(): readonly ForgeCall[] {
    return this.#calls;
  }

  /** The next call of the method is refused and changes nothing. Faults of one method are used in the order they were added. */
  failNext(fault: ForgeFault): void {
    this.#faults.push(fault);
  }

  /** The next pull request that the method returns differs from the real one, which stays as it is. */
  alterNext(method: ForgeMethod, changes: ReturnedChanges): void {
    this.#alterations[method].push(changes);
  }

  /** The next pull request that the method returns arrives when `until` settles. */
  holdNext(method: ForgeMethod, until: Promise<null>): void {
    this.#holds[method].push(until);
  }

  /** Adds a pull request: by default an open one that is ready for review. */
  seed({ repo, ...fields }: SeedPullRequest): PullRequestUrl {
    const url = pullRequestUrl(`https://forge.test/pulls/${this.#entries.size + 1}`);
    const pr = { url, open: true, draft: false, body: "", is_from_fork: false, ...fields };
    this.#entries.set(url, { repo, pr, isHeadFixed: false });
    return url;
  }

  close(url: PullRequestUrl): void {
    const entry = this.#known(url);
    entry.pr = { ...entry.pr, open: false };
  }

  open(url: PullRequestUrl): void {
    const entry = this.#known(url);
    entry.pr = { ...entry.pr, open: true };
  }

  /** The pull request shows this head from now on, such as a stale one, wherever the branch is. */
  setHead(url: PullRequestUrl, commit: CommitId): void {
    const entry = this.#known(url);
    entry.pr = { ...entry.pr, commit };
    entry.isHeadFixed = true;
  }

  pullRequest(url: PullRequestUrl): Promise<PullRequest> {
    return this.#current(this.#known(url));
  }

  async stop(): Promise<void> {
    await this.#server.stop(true);
  }

  #begin(call: ForgeCall): void {
    this.#calls.push(call);
    const index = this.#faults.findIndex(({ method }) => method === call.method);
    for (const { reason } of index === -1 ? [] : this.#faults.splice(index, 1)) throw refuse(FAULT_CODES[reason]);
  }

  #known(url: PullRequestUrl): Entry {
    const entry = this.#entries.get(url);
    if (!entry) throw refuse(-32006);
    return entry;
  }

  #openPullRequest(repo: RepositoryUrl, branch: BranchName): Entry | undefined {
    return [...this.#entries.values()].find(
      (entry) => entry.repo === repo && entry.pr.branch === branch && entry.pr.open && !entry.pr.is_from_fork,
    );
  }

  /** An open pull request follows its branch, unless the branch is in a fork, which this remote does not have. */
  async #current(entry: Entry): Promise<PullRequest> {
    const followsBranch = () => !entry.isHeadFixed && entry.pr.open && !entry.pr.is_from_fork;
    if (!followsBranch()) return entry.pr;
    const head = await this.#options.headOf(entry.repo, entry.pr.branch);
    // The pull request can have changed in the meantime: only its commit is replaced, and only if it still follows.
    if (head !== null && followsBranch()) entry.pr = { ...entry.pr, commit: head };
    return entry.pr;
  }

  async #returned(method: ForgeMethod, entry: Entry): Promise<PullRequest> {
    await this.#holds[method].shift();
    return { ...(await this.#current(entry)), ...this.#alterations[method].shift() };
  }

  #trace(direction: "sent" | "received", frame: string): void {
    this.#options.evidence.trace({ direction, connection: "fake-forge", transport: "http", frame });
  }
}
