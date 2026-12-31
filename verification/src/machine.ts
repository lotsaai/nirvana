import { branchName, commitId, encodeDef, idempotencyKey, parseAgentCommand, parseAgentEvent } from "@nirvana/wire";
import type { AgentEvent, BranchName, CommitId, ExecutionId, WorkspaceMeta } from "@nirvana/wire";
import {
  type Content,
  type ExecutionEnvironment,
  type ExecutionRecord,
  type JobRun,
  openingLines,
  type PublishingRun,
  readAgentEvents,
  type Repository,
  runRef,
  type RunRef,
  snapshotRef,
  type SnapshotRef,
  type CheckpointTransfer,
  type WorkerEffects,
  type WorkJournal,
  type WorkspaceFacts,
} from "@nirvana/worker";
import { bundleOf, Commits, deletedPaths, modifiedPaths, readBundle, type Remote } from "./commits.ts";
import { type PullRequests, unlessEnded } from "./forge.ts";
import type { Network } from "./link.ts";
import type { Messages } from "./log.ts";
import type { AgentRun, AgentStep, ExecutionScript } from "./script.ts";
import type { ObjectStorage } from "./storage.ts";
import { Stream, type VirtualTime } from "./time.ts";

export type TransferFault = 400 | 403 | 503 | "abort";
export interface ObservedTransfer {
  readonly operation: "PUT" | "GET";
  readonly execution: ExecutionId;
  readonly url: string;
  readonly status: number | "abort";
}

interface Workspace {
  readonly meta: WorkspaceMeta;
  files: Map<string, string>;
  tip: CommitId;
  head: CommitId;
  mergeHead: CommitId | null;
  conflicts: string[];
}

/** The files of an agent session, by role and path. */
type Sessions = Record<"job" | "publishing", Map<string, Uint8Array>>;

/** What a worker has asked for. The owner is the execution that it is for, or the branch that it names instead. */
export interface AskedEffect {
  readonly name: string;
  readonly owner: ExecutionId | BranchName | null;
  readonly at: number;
}

/** What the machine has completed, in order. */
export type MachineEvent =
  | { readonly kind: "saved"; readonly execution: ExecutionId; readonly record: ExecutionRecord }
  | { readonly kind: "removed" | "prepared" | "destroyed"; readonly execution: ExecutionId };

/** An archive that a worker has opened and may still decode. */
interface Decoding {
  readonly execution: ExecutionId;
  readonly branch: BranchName | null;
  readonly end: () => void;
}

interface Run {
  readonly ref: RunRef;
  readonly request: JobRun | PublishingRun;
  /** What the agent has written, as the bytes of a process. */
  readonly output: Stream<Uint8Array>;
  readonly ended: AbortController;
  /** Resolves when it is asked to end by itself. */
  readonly aborted: PromiseWithResolvers<null>;
  hasBegun: boolean;
  isAlive: boolean;
  lastWrite: number;
  errorOnStop: string | null;
}

class RunOver extends Error {}
class RunAborted extends Error {}

const NEVER = new Promise<never>(() => {});
const encoder = new TextEncoder();
const textIn = (bytes: Uint8Array | undefined): string | undefined => bytes && Buffer.from(bytes).toString();
const contentOf = (bytes: Uint8Array): Content => ({
  async *open() {
    // In parts that no format has.
    for (let start = 0; start < bytes.length; start += 7_919) yield bytes.slice(start, start + 7_919);
  },
});
const collect = async (parts: AsyncIterable<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(Buffer.concat(await Array.fromAsync(parts)));

export interface MachineOptions {
  readonly name: string;
  readonly script: readonly ExecutionScript[];
  readonly time: VirtualTime;
  readonly remote: Remote;
  readonly forge: PullRequests;
  readonly storage: ObjectStorage;
  readonly network: Network;
  readonly messages: Messages;
}

type Fault = { readonly until?: Promise<null>; readonly error?: Error; readonly loseResponse?: boolean };

/**
 * One machine with everything on it that outlives a worker process: its journal, workspaces, sessions and what it has
 * fetched. It does what it is asked for and reports facts, or fails when the test says so. It decides nothing about a job.
 */
export class Machine {
  readonly #options: MachineOptions;
  readonly events: MachineEvent[] = [];
  /** The last completed save of each record. */
  readonly #journal = new Map<ExecutionId, ExecutionRecord>();
  readonly #workspaces = new Map<ExecutionId, Workspace>();
  readonly #sessions = new Map<ExecutionId, Sessions>();
  readonly #snapshots = new Map<SnapshotRef, ReadonlyMap<string, string>>();
  readonly #runs = new Map<RunRef, Run>();
  /** What it has fetched, imported or made itself. */
  readonly #commits = new Commits();
  /** The session that the job agent of an execution has reported here. */
  readonly #reported = new Map<ExecutionId, string>();
  readonly #decoding = new Set<Decoding>();
  readonly #fetched = new Map<BranchName, CommitId>();
  /** What the worker has asked each run for, as it asked, in the order of their starts. */
  readonly #requests: (JobRun | PublishingRun)[] = [];
  /** The bundles that were made of the work of an execution, and those that were taken over for a branch. */
  readonly exported = new Map<ExecutionId, Uint8Array>();
  readonly imported = new Map<BranchName, Uint8Array>();
  readonly #steers: { readonly execution: ExecutionId; readonly message: string }[] = [];
  readonly #faults: { readonly name: string; readonly fault: Fault }[] = [];
  readonly #transferFaults: Record<ObservedTransfer["operation"], TransferFault[]> = { PUT: [], GET: [] };
  readonly #refusedUrls = new Set<string>();
  readonly transfers: ObservedTransfer[] = [];
  readonly #uploads = new Map<ExecutionId, Uint8Array>();
  readonly effects: AskedEffect[] = [];
  /** What the script did not provide for. */
  readonly problems: string[] = [];
  #count = 0;
  /** Time spent suspended on this machine, while the server clock advanced. */
  suspendedMs = 0;

  constructor(options: MachineOptions) {
    this.#options = options;
  }

  /** Hits the next request for this effect: it waits, and then fails when there is an error. */
  failNext(name: string, fault: Fault): void {
    this.#faults.push({ name, fault });
  }

  failTransfers(operation: ObservedTransfer["operation"], ...faults: readonly TransferFault[]): void {
    this.#transferFaults[operation].push(...faults);
  }

  uploaded(execution: ExecutionId): Uint8Array {
    const archive = this.#uploads.get(execution);
    if (!archive) throw new Error(`no checkpoint of ${execution} was uploaded`);
    return archive;
  }

  countOf = (name: string): number => this.effects.filter((effect) => effect.name === name).length;

  jobRunsOf = (execution: ExecutionId): JobRun[] =>
    this.#requests.filter((request) => request.role === "job").filter((request) => request.execution === execution);
  /** Those that publish the work of this execution. */
  publishingRunsOf = (execution: ExecutionId): PublishingRun[] =>
    this.#requests.filter((request) => request.role === "publishing").filter((request) => request.workExecution === execution);

  steersOf = (execution: ExecutionId): string[] =>
    this.#steers.filter((steer) => steer.execution === execution).map(({ message }) => message);

  /** The executions whose agents are at work. */
  alive = (): ExecutionId[] => [...this.#runs.values()].filter(({ isAlive }) => isAlive).map(({ request }) => request.execution);

  /** Whether something of the execution was made here that was not removed since. */
  holds(execution: ExecutionId): boolean {
    const last = this.events.findLast(
      (event) => event.execution === execution && (event.kind === "prepared" || event.kind === "destroyed"),
    );
    return this.#journal.has(execution) || last?.kind === "prepared" || this.alive().includes(execution);
  }

  /** The whole machine ends, with the agents that a killed worker has left at work. */
  shutDown(): void {
    for (const run of this.#runs.values()) this.#end(run);
  }

  /** What a new worker process on this machine runs on, and how it is killed. */
  boot(): { readonly effects: WorkerEffects; readonly kill: () => void } {
    const { time, network, forge, messages, name } = this.#options;
    const timers = new Set<() => void>();
    let isDead = false;
    /** A process that has ended asks for nothing any more, and learns of nothing. */
    const effect: EffectRunner = async (what, owner, action, signal) => {
      if (isDead || !time.allows(what)) return NEVER;
      this.#ask(what, owner);
      const index = this.#faults.findIndex((fault) => fault.name === what);
      const fault = index === -1 ? null : (this.#faults.splice(index, 1)[0]?.fault ?? null);
      if (fault?.until) await (signal ? unlessEnded(fault.until, signal) : fault.until);
      if (isDead) return NEVER;
      if (fault?.error) throw fault.error;
      signal?.throwIfAborted();
      try {
        const result = await action();
        if (fault?.loseResponse) throw new Error(`lost response to ${what}`);
        return isDead ? NEVER : result;
      } catch (error) {
        if (isDead) return NEVER;
        throw error;
      }
    };
    const effects: WorkerEffects = {
      time: {
        now: () => (this.suspendedMs ? new Date(time.now().getTime() - this.suspendedMs) : time.now()),
        after: (seconds, action) => {
          if (isDead) return () => {};
          const cancel = time.after(seconds, () => {
            timers.delete(cancel);
            action();
          });
          timers.add(cancel);
          return () => {
            timers.delete(cancel);
            cancel();
          };
        },
      },
      log: (level, message, error) => {
        if (!isDead) messages.log(level, `${name}: ${message}`, error);
      },
      keys: {
        next: () => {
          this.#count += 1;
          const owner = Buffer.from(name).toString("hex").slice(-8).padStart(8, "0");
          return idempotencyKey(`${owner}-0000-4000-8000-${this.#count.toString(16).padStart(12, "0")}`);
        },
      },
      link: { connect: (token) => (isDead ? NEVER : network.link.connect(token)) },
      journal: this.#journalWith(effect),
      environment: this.#environmentWith(effect),
      repository: this.#repositoryWith(effect),
      transfer: this.#transferWith(effect),
      forge: {
        create: (request, signal) => effect("forge.create", null, () => forge.provider.create(request, signal), signal),
        find: (request, signal) => effect("forge.find", null, () => forge.provider.find(request, signal), signal),
        read: (request, signal) => effect("forge.read", null, () => forge.provider.read(request, signal), signal),
        update: (request, signal) => effect("forge.update", null, () => forge.provider.update(request, signal), signal),
      },
    };
    const kill = (): void => {
      isDead = true;
      for (const cancel of timers) cancel();
      // Its agents go on, and nobody hears of them.
      network.dropConnections();
      for (const { end } of this.#decoding) end();
    };
    return { effects, kill };
  }

  /** An execution that asks for something has finished to decode. Any other says nothing about that. */
  #ask(name: string, owner: AskedEffect["owner"]): void {
    this.effects.push({ name, owner, at: this.#options.time.now().getTime() });
    for (const { execution, branch, end } of this.#decoding) if (owner !== null && (owner === execution || owner === branch)) end();
  }

  /** An archive for an execution. No time passes from when it is opened until that execution goes on. */
  #archiveOf(bytes: Uint8Array, execution: ExecutionId): Content {
    const { open } = contentOf(bytes);
    return {
      open: () => {
        const { promise, resolve } = Promise.withResolvers<null>();
        const branch = this.#journal.get(execution)?.grant.publishing?.branch ?? null;
        const decoding: Decoding = {
          execution,
          branch,
          end: () => {
            this.#decoding.delete(decoding);
            resolve(null);
          },
        };
        this.#decoding.add(decoding);
        this.#options.time.holdFor(promise);
        return open();
      },
    };
  }

  #journalWith(effect: EffectRunner): WorkJournal {
    return {
      entries: () => effect("journal.entries", null, () => [...this.#journal.values()].map((record) => structuredClone(record))),
      save: (record) => {
        const snapshot = structuredClone(record);
        const execution = snapshot.grant.execution_id;
        return effect("journal.save", execution, () => {
          this.#journal.set(execution, snapshot);
          this.events.push({ kind: "saved", execution, record: snapshot });
        });
      },
      remove: (execution) =>
        effect("journal.remove", execution, () => {
          this.#journal.delete(execution);
          this.events.push({ kind: "removed", execution });
        }),
    };
  }

  #transferWith(effect: EffectRunner): CheckpointTransfer {
    const { storage } = this.#options;
    const next = (operation: ObservedTransfer["operation"], url: string): TransferFault | null => {
      if (this.#refusedUrls.has(url)) return 403;
      const fault = this.#transferFaults[operation].shift() ?? null;
      if (fault === 403) this.#refusedUrls.add(url);
      return fault;
    };
    const observe = (operation: ObservedTransfer["operation"], url: string, status: ObservedTransfer["status"]): void => {
      const execution = storage.grants.get(url)?.execution;
      if (!execution) throw new Error("the URL was never granted");
      this.transfers.push({ operation, execution, url, status });
    };
    return {
      upload: ({ url }, archive, signal) =>
        effect(
          "transfer.upload",
          storage.grants.get(url)?.execution ?? null,
          async () => {
            const bytes = await collect(archive.open());
            const fault = next("PUT", url);
            const status = fault ?? storage.put(url, bytes);
            observe("PUT", url, status);
            if (status === "abort") throw new Error("the connection was reset");
            const execution = storage.grants.get(url)?.execution;
            if (status === 200 && execution) this.#uploads.set(execution, bytes);
            return status;
          },
          signal,
        ),
      download: ({ url }, execution, signal) =>
        effect(
          "transfer.download",
          execution,
          () => {
            const fault = next("GET", url);
            const found = fault ?? storage.get(url);
            observe("GET", url, found instanceof Uint8Array ? 200 : found);
            if (found === "abort") throw new Error("the connection was reset");
            return found instanceof Uint8Array ? this.#archiveOf(found, execution) : found;
          },
          signal,
        ),
    };
  }

  /** Brings what is known of the remote up to date. */
  #update(): void {
    const { remote } = this.#options;
    if (remote.isGone) throw new Error("the fetch failed: the repository cannot be reached");
    this.#fetched.clear();
    for (const tag of remote.tags.values()) this.#commits.add(remote.commits.history(tag).toReversed());
    for (const branch of remote.branches()) {
      const tip = remote.tip(branch);
      if (!tip) continue;
      this.#fetched.set(branch, tip);
      this.#commits.add(remote.commits.history(tip).toReversed());
    }
  }

  #requireRepo(repo: string): void {
    if (repo !== this.#options.remote.url) throw new Error(`there is no repository ${repo}`);
  }

  #require(repo: string, ...commits: readonly CommitId[]): void {
    this.#requireRepo(repo);
    for (const commit of commits) if (!this.#commits.has(commit)) throw new Error(`this machine does not have ${commit}`);
  }

  #repositoryWith(effect: EffectRunner): Repository {
    const { remote } = this.#options;
    const commits = this.#commits;
    return {
      resolve: (repo, ref, signal) =>
        effect(
          "repository.resolve",
          null,
          () => {
            this.#requireRepo(repo);
            this.#update();
            const branch = this.#fetched.get(branchName(ref)) ?? null;
            const id = !branch && /^[0-9a-f]{40}$/u.test(ref) && commits.has(commitId(ref)) ? commitId(ref) : null;
            return { commit: branch ?? remote.tags.get(ref) ?? id, isBranch: branch !== null, defaultBranch: remote.defaultBranch };
          },
          signal,
        ),
      push: ({ repo, branch, commit, work }, signal) =>
        effect(
          "repository.push",
          branch,
          async () => {
            this.#requireRepo(repo);
            const bundle = work && readBundle(await collect(work.content.open()));
            // What is sent has to be the work itself.
            if (bundle && (bundle.tip !== commit || bundle.base !== work.base || bundle.branch !== branch)) {
              throw new Error(`a push of ${commit} came with other work`);
            }
            if (bundle) {
              this.#require(repo, bundle.base);
              commits.add(bundle.commits);
            }
            this.#require(repo, commit);
            return remote.receive(branch, commit, commits.history(commit).toReversed());
          },
          signal,
        ),
      fetch: (repo, branch, signal) =>
        effect(
          "repository.fetch",
          branch,
          () => {
            this.#requireRepo(repo);
            this.#update();
            return this.#fetched.get(branch) ?? null;
          },
          signal,
        ),
      fetched: (repo, branch) =>
        effect("repository.fetched", branch, () => {
          this.#requireRepo(repo);
          return this.#fetched.get(branch) ?? null;
        }),
      obtain: (repo, commit, signal) =>
        effect(
          "repository.obtain",
          null,
          () => {
            this.#requireRepo(repo);
            this.#update();
            return commits.has(commit);
          },
          signal,
        ),
      isAncestor: (repo, ancestor, commit) =>
        effect("repository.isAncestor", null, () => {
          this.#require(repo, ancestor, commit);
          return commits.isAncestor(ancestor, commit);
        }),
      mergeBase: (repo, one, other) =>
        effect("repository.mergeBase", null, () => {
          this.#require(repo, one, other);
          return commits.mergeBase(one, other);
        }),
      changedFiles: (repo, kind, from, to) =>
        effect("repository.changedFiles", null, () => {
          this.#require(repo, from, to);
          return (kind === "deleted" ? deletedPaths : modifiedPaths)(commits.get(from).files, commits.get(to).files);
        }),
      message: (repo, commit) =>
        effect("repository.message", null, () => {
          this.#require(repo, commit);
          return commits.get(commit).message;
        }),
      mentioning: (repo, branch, text) =>
        effect("repository.mentioning", branch, () => {
          this.#requireRepo(repo);
          const tip = this.#fetched.get(branch);
          if (!tip) throw new Error(`${branch} was not fetched`);
          return commits
            .history(tip)
            .filter(({ message }) => message.includes(text))
            .map(({ id }) => id);
        }),
      importWork: (repo, branch, work) =>
        effect("repository.importWork", branch, async () => {
          this.#requireRepo(repo);
          const bytes = await collect(work.open());
          for (const { branch: decoded, end } of this.#decoding) if (decoded === branch) end();
          this.imported.set(branch, bytes);
          const bundle = readBundle(bytes);
          this.#require(repo, bundle.base);
          if (bundle.branch !== branch) throw new Error(`the bundle has no branch ${branch}`);
          commits.add(bundle.commits);
          this.#require(repo, bundle.tip);
          return bundle.tip;
        }),
    };
  }

  #workspaceOf(execution: ExecutionId): Workspace {
    const workspace = this.#workspaces.get(execution);
    if (!workspace) throw new Error("the execution has no workspace");
    return workspace;
  }

  #isIgnored = (path: string, files: ReadonlyMap<string, string>): boolean =>
    (files.get(".gitignore")?.includes("*.log") ?? false) && path.endsWith(".log");

  /** Everything in the workspace, except for ignored files. */
  #contentOf = ({ files }: Workspace): Map<string, string> => new Map([...files].filter(([path]) => !this.#isIgnored(path, files)));

  #compare(workspace: Workspace, files: ReadonlyMap<string, string>) {
    const base = this.#commits.get(workspace.meta.baseSha).files;
    const deletedFromBase = deletedPaths(base, files);
    const differsFromBase = deletedFromBase.length > 0 || modifiedPaths(base, files).length > 0 || deletedPaths(files, base).length > 0;
    return { differsFromBase, deletedFromBase };
  }

  #factsOf(workspace: Workspace, compared: ReadonlyMap<string, string> | null): WorkspaceFacts {
    const commits = this.#commits;
    const { head, tip, mergeHead, conflicts, meta } = workspace;
    const committed = commits.get(head).files;
    const files = this.#contentOf(workspace);
    return {
      ...this.#compare(workspace, compared ?? committed),
      uncommittedPaths: [
        ...[...deletedPaths(committed, files), ...modifiedPaths(committed, files)].filter((path) => !conflicts.includes(path)),
        ...(mergeHead ? ["MERGE_HEAD"] : []),
      ],
      untrackedPaths: deletedPaths(files, committed).filter((path) => !conflicts.includes(path)),
      conflictedPaths: conflicts,
      branchTip: tip,
      head: { commit: head, message: commits.get(head).message, isDescendantOfBase: commits.isAncestor(meta.baseSha, head) },
    };
  }

  #environmentWith(effect: EffectRunner): ExecutionEnvironment {
    const { time } = this.#options;
    const commits = this.#commits;
    const known = (ref: SnapshotRef): ReadonlyMap<string, string> => {
      const files = this.#snapshots.get(ref);
      if (!files) throw new Error(`there is no snapshot ${ref}`);
      return files;
    };
    return {
      prepare: ({ execution, repo, base, baseRef, branch }) =>
        effect("environment.prepare", execution, () => {
          this.#require(repo, base);
          const meta: WorkspaceMeta = {
            driver: "worktree",
            path: `/machines/${this.#options.name}/${execution}`,
            branch,
            repoPath: `/machines/${this.#options.name}/mirror`,
            baseSha: base,
            baseRef,
          };
          const files = new Map(commits.get(base).files);
          this.#workspaces.set(execution, { meta, files, tip: base, head: base, mergeHead: null, conflicts: [] });
          this.#sessions.set(execution, { job: new Map(), publishing: new Map() });
          this.events.push({ kind: "prepared", execution });
          return meta;
        }),
      restoreSession: (execution, files) =>
        effect("environment.restoreSession", execution, async () => {
          const session = this.#sessions.get(execution)?.job;
          if (!session) throw new Error("the execution has no workspace");
          for await (const { path, parts } of files) {
            if (session.has(path)) throw new Error(`session file already exists: ${path}`);
            session.set(path, await collect(parts));
          }
          for (const { execution: decoded, end } of this.#decoding) if (decoded === execution) end();
        }),
      reserve: (request) =>
        effect("environment.reserve", request.execution, () => {
          this.#count += 1;
          const ref = runRef(`${this.#options.name}-run-${this.#count}`);
          this.#runs.set(ref, {
            ref,
            request: structuredClone(request),
            output: new Stream(),
            ended: new AbortController(),
            aborted: Promise.withResolvers<null>(),
            hasBegun: false,
            isAlive: false,
            lastWrite: 0,
            errorOnStop: null,
          });
          return ref;
        }),
      begin: (ref) => {
        const run = this.#runs.get(ref);
        if (!run || run.hasBegun) throw new Error("the run is not reserved");
        this.#ask("environment.begin", run.request.execution);
        const recorded = this.#journal.get(run.request.execution);
        if (recorded?.jobRun?.ref !== ref && recorded?.publishingRun?.ref !== ref)
          this.problems.push("a run began before the journal had it");
        const other = [...this.#runs.values()].find(({ isAlive, request }) => isAlive && request.execution === run.request.execution);
        if (other) this.problems.push("two runs of an execution were at work at the same time");
        run.hasBegun = true;
        run.isAlive = true;
        void this.#play(run);
        return readAgentEvents(run.output);
      },
      lastWrite: (ref) =>
        effect("environment.lastWrite", this.#runs.get(ref)?.request.execution ?? null, () => this.#runs.get(ref)?.lastWrite ?? 0),
      abort: (ref) =>
        effect("environment.abort", this.#runs.get(ref)?.request.execution ?? null, async () => {
          const run = this.#runs.get(ref);
          if (!run?.isAlive) return;
          run.aborted.resolve(null);
          // It has a moment to end by itself.
          const { promise, resolve } = Promise.withResolvers<null>();
          const cancel = time.after(2, () => resolve(null));
          run.ended.signal.addEventListener("abort", () => resolve(null));
          await promise;
          cancel();
        }),
      stop: (ref) =>
        effect("environment.stop", this.#runs.get(ref)?.request.execution ?? null, () => {
          const run = this.#runs.get(ref);
          if (!run) return;
          if (run.isAlive && run.errorOnStop !== null)
            run.output.push(encoder.encode(`${encodeDef("AgentEvent", { type: "result", outcome: "error", error: run.errorOnStop })}\n`));
          this.#end(run);
        }),
      snapshot: (execution) =>
        effect("environment.snapshot", execution, () => {
          const workspace = this.#workspaceOf(execution);
          this.#count += 1;
          const ref = snapshotRef(`${this.#options.name}-snapshot-${this.#count}`);
          const files = this.#contentOf(workspace);
          this.#snapshots.set(ref, files);
          return { ref, facts: this.#factsOf(workspace, files) };
        }),
      facts: (execution) => effect("environment.facts", execution, () => this.#factsOf(this.#workspaceOf(execution), null)),
      compare: (execution, ref) => effect("environment.compare", execution, () => this.#compare(this.#workspaceOf(execution), known(ref))),
      inspect: (execution, ref) =>
        effect("environment.inspect", execution, () => {
          const workspace = this.#workspaceOf(execution);
          const deletedSinceSnapshot = deletedPaths(known(ref), commits.get(workspace.head).files);
          return { ...this.#factsOf(workspace, null), deletedSinceSnapshot };
        }),
      reset: (execution, ref) =>
        effect("environment.reset", execution, () => {
          const workspace = this.#workspaceOf(execution);
          const { baseSha } = workspace.meta;
          Object.assign(workspace, { files: new Map(known(ref)), tip: baseSha, head: baseSha, mergeHead: null, conflicts: [] });
        }),
      checkout: (execution, commit) =>
        effect("environment.checkout", execution, () => {
          this.#require(this.#options.remote.url, commit);
          const files = new Map(commits.get(commit).files);
          Object.assign(this.#workspaceOf(execution), { files, tip: commit, head: commit, mergeHead: null, conflicts: [] });
        }),
      transcript: (execution, session) =>
        effect("environment.transcript", execution, () => {
          const reported = this.#reported.get(execution) ?? null;
          if (session !== reported) this.problems.push(`the transcript of ${session} was asked for, and the session is ${reported}`);
          return [...(this.#sessions.get(execution)?.job ?? [])].map(([path, bytes]) => ({ path, content: contentOf(bytes.slice()) }));
        }),
      exportWork: (execution, base, head) =>
        effect("environment.exportWork", execution, () => {
          const { tip, meta } = this.#workspaceOf(execution);
          if (tip !== head) throw new Error(`the branch is at ${tip}, not at ${head}`);
          const bytes = bundleOf(commits, meta.branch, base, head);
          this.exported.set(execution, bytes);
          return contentOf(bytes);
        }),
      destroy: (execution) =>
        effect("environment.destroy", execution, () => {
          if (this.alive().includes(execution)) this.problems.push("a workspace was destroyed under a running agent");
          this.#workspaces.delete(execution);
          this.#sessions.delete(execution);
          this.events.push({ kind: "destroyed", execution });
        }),
    };
  }

  #end(run: Run): void {
    run.isAlive = false;
    run.ended.abort(new RunOver());
    run.output.end();
  }

  #scriptOf(request: JobRun | PublishingRun): AgentRun {
    const { role } = request;
    const execution = request.role === "publishing" ? request.workExecution : request.execution;
    const ofRole = this.#options.script.filter((script) => script.role === role);
    const script = ofRole.find((one) => one.execution === execution) ?? ofRole.find((one) => one.execution === "any");
    const count = (role === "job" ? this.jobRunsOf(execution) : this.publishingRunsOf(execution)).length;
    const run = script?.runs[count - 1];
    if (run) return run;
    this.problems.push(`run ${count} of the ${role} agent of ${execution} is not in the script`);
    return { steps: [], end: { kind: "crash" } };
  }

  /** Does what the script says, until it ends or is stopped. */
  async #play(run: Run): Promise<void> {
    const { ended, aborted, request } = run;
    const { time } = this.#options;
    const workspace = this.#workspaceOf(request.execution);
    const files = this.#sessions.get(request.execution)?.[request.role] ?? new Map<string, Uint8Array>();
    const file: { name: string | null } = { name: null };
    const orStopped = <T>(promise: Promise<T>): Promise<T> => unlessEnded(promise, ended.signal);
    const orAborted = <T>(promise: Promise<T>): Promise<T> =>
      orStopped(
        Promise.race([
          promise,
          aborted.promise.then((): never => {
            throw new RunAborted();
          }),
        ]),
      );
    const record = (event: AgentEvent): void => {
      if (file.name === null) return;
      files.set(
        file.name,
        Buffer.concat([files.get(file.name) ?? new Uint8Array(), encoder.encode(`${encodeDef("AgentEvent", event)}\n`)]),
      );
      run.lastWrite = time.now().getTime();
    };
    const say = (event: AgentEvent): void => {
      if (event.type !== "status" && event.type !== "usage") record(event);
      if (event.type === "status" && event.status === "session_started" && request.role === "job") {
        this.#reported.set(request.execution, event.session_id);
      }
      run.output.push(encoder.encode(`${encodeDef("AgentEvent", event)}\n`));
    };
    try {
      this.#requests.push(request);
      const { steps, end } = this.#scriptOf(request);
      if (end.kind === "hang") run.errorOnStop = end.error_on_stop ?? null;
      // It knows no more than the lines that it reads.
      const [command, ...further] = openingLines(request, workspace.meta.path, `/sessions/${request.role}`).map(parseAgentCommand);
      if (command?.type !== "run" || command.role !== request.role) throw new Error("the first line does not start the agent");
      if (command.mode === "resume") {
        const session = command.session_id;
        const name = `${session}.jsonl`;
        const text = textIn(files.get(name));
        const first = text?.split("\n")[0];
        if (first === undefined) return say({ type: "result", outcome: "error", error: `no session ${session}` });
        const reply = command.role === "job" ? command.reply : undefined;
        if (reply && !text?.includes(JSON.stringify(reply.question_id))) {
          return say({ type: "result", outcome: "error", error: `no question ${reply.question_id}` });
        }
        file.name = name;
        say(parseAgentEvent(first));
      }
      const steers = further.flatMap((line) => (line.type === "steer" ? [line.message] : []));
      for (const step of steps) {
        await orAborted(Promise.resolve());
        if (step.kind === "start_session") {
          const event = { type: "status", status: "session_started", session_id: step.session_id } as const;
          if (step.is_saved) {
            file.name = `${step.session_id}.jsonl`;
            record(event);
          }
          say(event);
        } else if (step.kind === "emit") say(step.event);
        else if (step.kind === "write_session_file") {
          files.set(step.path, Buffer.from(step.content));
          run.lastWrite = time.now().getTime();
        } else if (step.kind === "wait") await orAborted(step.until);
        else if (step.kind === "await_steer") {
          const message = steers.shift();
          if (message === undefined) await orAborted(NEVER);
          else this.#steers.push({ execution: request.execution, message });
        } else if (step.kind === "write_session") {
          record({ type: "message", text: "Still at it" });
        } else this.#change(workspace, request, step);
      }
      await orAborted(Promise.resolve());
      if (end.kind === "emit") say(end.event);
      else if (end.kind === "babble") run.output.push(encoder.encode("not JSON\n"));
      else if (end.kind === "hang") await (end.ignores_abort ? orStopped(NEVER) : orAborted(NEVER));
    } catch (error) {
      if (error instanceof RunAborted) say({ type: "result", outcome: "aborted", summary: "Aborted." });
      else if (!(error instanceof RunOver))
        this.problems.push(`the script failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.#end(run);
    }
  }

  /** What an agent does to the workspace. */
  #change(
    workspace: Workspace,
    request: JobRun | PublishingRun,
    step: Extract<AgentStep, { readonly kind: "write_file" | "delete_file" | "commit" | "merge" }>,
  ): void {
    const commits = this.#commits;
    if (step.kind === "write_file") return void workspace.files.set(step.path, step.content);
    if (step.kind === "delete_file") {
      if (!workspace.files.delete(step.path)) throw new Error(`there is no file ${step.path}`);
      return;
    }
    if (request.role !== "publishing") throw new Error("only a publisher commits");
    const commit = (message: string, { trailer = true, is_detached: isDetached = false, is_orphan: isOrphan = false } = {}): void => {
      const files = this.#contentOf(workspace);
      const { uncommittedPaths, untrackedPaths } = this.#factsOf(workspace, null);
      if (!workspace.mergeHead && uncommittedPaths.length + untrackedPaths.length === 0) throw new Error("nothing to commit");
      const text = trailer ? `${message}\n\nNirvana-Execution: ${request.workExecution}\n` : `${message}\n`;
      const parents = workspace.mergeHead ? [workspace.head, workspace.mergeHead] : [workspace.head];
      const { id } = commits.make(isOrphan ? [] : parents, files, text);
      Object.assign(workspace, { head: id, tip: isDetached ? workspace.tip : id, mergeHead: null, conflicts: [] });
    };
    if (step.kind === "commit") return commit(step.message, step);

    const branch = branchName(step.theirs.replace("refs/remotes/origin/", ""));
    const theirs = this.#fetched.get(branch);
    if (!theirs || commits.isAncestor(theirs, workspace.head)) throw new Error(`${step.theirs} was not merged`);
    const [base, ours, other] = [commits.mergeBase(workspace.head, theirs), workspace.head, theirs].map((id) => commits.get(id).files);
    if (!base || !ours || !other) throw new Error("the merge has no sides");
    for (const path of new Set([...base.keys(), ...ours.keys(), ...other.keys()])) {
      const [before, mine, yours] = [base.get(path), ours.get(path), other.get(path)];
      if (mine === yours || yours === before) continue;
      if (mine !== before) workspace.conflicts.push(path);
      if (yours === undefined) workspace.files.delete(path);
      else workspace.files.set(path, yours);
    }
    workspace.mergeHead = theirs;
    if (!step.commit) {
      if (workspace.conflicts.length === 0) throw new Error("the merge has no conflict that could be left");
      return;
    }
    for (const path of workspace.conflicts) {
      const content = step.commit.resolutions[path];
      if (content === undefined) throw new Error(`the script does not resolve the conflict in ${path}`);
      workspace.files.set(path, content);
    }
    const { conflicts } = workspace;
    commit(step.commit.message);
    if (step.commit.has_conflicts) workspace.conflicts = conflicts;
  }
}

type EffectRunner = <T>(what: string, owner: AskedEffect["owner"], action: () => Promise<T> | T, signal?: AbortSignal) => Promise<T>;
