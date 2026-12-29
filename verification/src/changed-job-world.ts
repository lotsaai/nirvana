import { type ControlPlane, createControlPlane } from "@nirvana/control-plane";
import { createWireClient, idempotencyKey, inspectRequest, parseResponse } from "@nirvana/wire";
import type {
  AdminMethod,
  AgentEvent,
  CommitId,
  ExecutionId,
  ForgeCreatePrParams,
  GitRef,
  Params,
  PullRequest,
  RepositoryUrl,
  RequestId,
  Result,
  SignedUrl,
  Timestamp,
  WireClient,
  WorkerMethod,
  WorkspaceMeta,
} from "@nirvana/wire";
import type {
  Content,
  ControlConnection,
  ExecutionRecord,
  JobRun,
  PublicationFacts,
  PublishingRun,
  PushRequest,
  ResolvedRevision,
  RunRef,
  SessionFile,
  SnapshotRef,
  WorkerEffects,
  WorkspaceRequest,
  WorkspaceSnapshot,
} from "@nirvana/worker";
import { Identities } from "./identities.ts";
import { Messages } from "./log.ts";
import { createState } from "./state.ts";
import { Stream, VirtualTime } from "./time.ts";

/** What happened, in the order in which it did. */
export type Entry =
  | { readonly kind: "requested" | "completed"; readonly name: string }
  | { readonly kind: "saved"; readonly record: ExecutionRecord }
  | { readonly kind: "began"; readonly run: RunRef }
  | { readonly kind: "connected" }
  | { readonly kind: "sent"; readonly method: WorkerMethod; readonly id: RequestId }
  | { readonly kind: "generated" | "delivered"; readonly method: WorkerMethod; readonly id: RequestId }
  | { readonly kind: "notified"; readonly at: Date };

const describe = (entry: Entry): string => {
  switch (entry.kind) {
    case "requested":
    case "completed":
      return `${entry.kind} ${entry.name}`;
    case "saved":
      return "completed journal.save";
    case "sent":
      return `worker sent ${entry.method} #${entry.id}`;
    case "generated":
    case "delivered":
      return `reply to ${entry.method} #${entry.id} ${entry.kind}`;
    default:
      return entry.kind;
  }
};

/** A request for an effect. It is held until the test completes it. */
export interface Effect<A, T> {
  readonly args: A;
  complete(value: T): void;
}

/** One kind of effect. Arguments are kept as they were when it was requested. */
export class Port<A, T> {
  readonly name: string;
  readonly requests: A[] = [];
  readonly pending: Effect<A, T>[] = [];
  readonly #answers: ((args: A) => T)[] = [];
  readonly #trace: Entry[];

  constructor(name: string, trace: Entry[]) {
    this.name = name;
    this.#trace = trace;
  }

  /** Completes the next request at once, for effects whose order among each other means nothing. */
  answerOnce(answer: (args: A) => T): void {
    this.#answers.push(answer);
  }

  get unusedAnswers(): number {
    return this.#answers.length;
  }

  request(args: A): Promise<T> {
    this.requests.push(args);
    this.#trace.push({ kind: "requested", name: this.name });
    const { promise, resolve } = Promise.withResolvers<T>();
    const complete = (value: T): void => {
      this.#trace.push({ kind: "completed", name: this.name });
      resolve(value);
    };
    const answer = this.#answers.shift();
    if (answer) complete(answer(args));
    else this.pending.push({ args, complete });
    return promise;
  }
}

/** Lets a port be asked about without its types. */
type AnyPort = { readonly name: string; readonly pending: { readonly length: number } };

/** The reply to one request, which reaches the worker when the test says so. */
export interface HeldReply<M extends WorkerMethod> {
  /** The reply, once the control plane has made it. */
  result(): Result<M>;
  deliver(): void;
}

interface Frame {
  readonly method: WorkerMethod;
  readonly id: RequestId;
  readonly params: object;
  readonly text: string;
}

export interface WorldSettings {
  readonly start: Date;
  readonly adminToken: string;
  readonly workerToken: string;
  readonly origin: string;
  readonly upload: SignedUrl;
  readonly leaseTtl: number;
  readonly checkpointUrlTtl: number;
  readonly notifyInterval: number;
}

/**
 * Everything outside of the two applications. It connects them, moves time, and records and holds every effect. It never
 * answers a call, and decides nothing about a job.
 */
export class World {
  readonly trace: Entry[] = [];
  readonly messages = new Messages();
  readonly time: VirtualTime;
  readonly identities: Identities;
  readonly control: ControlPlane;
  readonly grantedUploads: { readonly execution: ExecutionId; readonly expiresAt: Timestamp; readonly origin: string }[] = [];
  readonly tokens: string[] = [];
  readonly #ports: AnyPort[] = [];

  readonly exists = this.#port<ExecutionId, boolean>("checkpoints.exists");
  readonly save = this.#port<ExecutionRecord, null>("journal.save");
  readonly remove = this.#port<ExecutionId, null>("journal.remove");
  readonly resolve = this.#port<{ readonly repo: RepositoryUrl; readonly ref: GitRef }, ResolvedRevision>("repository.resolve");
  readonly push = this.#port<PushRequest, "pushed">("repository.push");
  readonly create = this.#port<ForgeCreatePrParams, { readonly kind: "created"; readonly pr: PullRequest }>("forge.create");
  readonly upload = this.#port<{ readonly destination: SignedUrl; readonly archive: Content }, number>("transfer.upload");
  readonly prepare = this.#port<WorkspaceRequest, WorkspaceMeta>("environment.prepare");
  readonly reserve = this.#port<JobRun | PublishingRun, RunRef>("environment.reserve");
  readonly stop = this.#port<RunRef, null>("environment.stop");
  readonly snapshot = this.#port<ExecutionId, WorkspaceSnapshot>("environment.snapshot");
  readonly inspect = this.#port<{ readonly execution: ExecutionId; readonly baseline: SnapshotRef }, PublicationFacts>(
    "environment.inspect",
  );
  readonly transcript = this.#port<{ readonly execution: ExecutionId; readonly session: string | null }, readonly SessionFile[]>(
    "environment.transcript",
  );
  readonly exportWork = this.#port<{ readonly execution: ExecutionId; readonly base: CommitId; readonly head: CommitId }, Content>(
    "environment.exportWork",
  );
  readonly destroy = this.#port<ExecutionId, null>("environment.destroy");

  readonly #settings: WorldSettings;
  readonly #failures: Error[] = [];
  readonly #frames: Frame[] = [];
  readonly #replies = new Map<RequestId, string>();
  readonly #holds = new Map<WorkerMethod, (id: RequestId, deliver: () => void) => void>();
  readonly #runs = new Map<RunRef, Stream<AgentEvent>>();
  readonly #admin: WireClient<AdminMethod>;
  #adminCalls = 0;
  #keys = 0;
  #barrier: HeldReply<WorkerMethod> | null = null;
  readonly #journal = new Map<ExecutionId, ExecutionRecord>();
  readonly #stopped = new Set<RunRef>();
  /** What no save, start or removal may do, whether the test holds it or not. */
  readonly violations: string[] = [];
  readonly notifications: { readonly at: Date; readonly text: string }[] = [];

  constructor(settings: WorldSettings) {
    this.#settings = settings;
    this.time = new VirtualTime(settings.start);
    this.identities = new Identities(settings.workerToken);
    this.control = createControlPlane(
      {
        adminToken: settings.adminToken,
        leases: {
          leaseTtl: settings.leaseTtl,
          checkpointUrlTtl: settings.checkpointUrlTtl,
          announcements: { limit: 1, interval: settings.notifyInterval },
        },
      },
      {
        state: createState(),
        identities: this.identities,
        time: this.time,
        log: this.messages.log,
        checkpoints: {
          grantUpload: (execution, expiresAt, origin) => {
            this.grantedUploads.push({ execution, expiresAt, origin });
            return settings.upload;
          },
          grantDownload: () => this.#refuse("checkpoints.grantDownload"),
          exists: (execution) => this.exists.request(execution),
        },
      },
    );
    this.#admin = createWireClient<AdminMethod>(async (text) => (await this.control.admin(settings.adminToken, text)).text);
  }

  #port<A, T>(name: string): Port<A, T> {
    const port = new Port<A, T>(name, this.trace);
    this.#ports.push(port);
    return port;
  }

  #isDelivered(method: WorkerMethod): boolean {
    return this.trace.some((entry) => entry.kind === "delivered" && entry.method === method);
  }

  /** Compares a save with the one that was completed before it. */
  #checkSave(record: ExecutionRecord): void {
    const previous = this.#journal.get(record.grant.execution_id);
    if (!previous) return;
    for (const field of ["jobRun", "publishingRun"] as const) {
      const run = previous[field]?.ref;
      if (run && record[field]?.ref !== run && !this.#stopped.has(run))
        this.violations.push(`${field} was cleared before its stop had completed`);
      const next = record[field]?.ref;
      if (next && this.#stopped.has(next) && next !== run) this.violations.push(`${field} came back after its stop had completed`);
    }
    const { unanswered } = previous;
    if (unanswered && !Bun.deepEquals(record.unanswered, unanswered) && !this.#isDelivered(unanswered.method)) {
      this.violations.push(`the unanswered ${unanswered.method} was dropped before its reply was delivered`);
    }
  }

  /** An effect that this scenario has no use for. */
  #refuse(name: string): never {
    const error = new Error(`unexpected ${name}`);
    this.#failures.push(error);
    throw error;
  }

  /** What the worker runs on. */
  effects(): WorkerEffects {
    const unexpected = (name: string) => async () => this.#refuse(name);
    return {
      time: this.time,
      log: this.messages.log,
      link: { connect: (token) => this.#connect(token) },
      keys: {
        next: () => {
          this.#keys += 1;
          return idempotencyKey(`00000000-0000-4000-8000-${this.#keys.toString(16).padStart(12, "0")}`);
        },
      },
      journal: {
        entries: async () => [...this.#journal.values()].map((record) => structuredClone(record)),
        save: async (record) => {
          const snapshot = structuredClone(record);
          this.#checkSave(snapshot);
          await this.save.request(snapshot);
          this.#journal.set(snapshot.grant.execution_id, snapshot);
          this.trace.push({ kind: "saved", record: snapshot });
        },
        remove: async (execution) => {
          if (!this.#isDelivered("job_finished"))
            this.violations.push("the record was removed before the reply to job_finished was delivered");
          await this.remove.request(execution);
          this.#journal.delete(execution);
        },
      },
      repository: {
        resolve: (repo, ref) => this.resolve.request({ repo, ref }),
        push: ({ work, ...request }) => this.push.request({ ...request, work: work && { ...work } }),
        fetch: unexpected("repository.fetch"),
        fetched: unexpected("repository.fetched"),
        obtain: unexpected("repository.obtain"),
        isAncestor: unexpected("repository.isAncestor"),
        mergeBase: unexpected("repository.mergeBase"),
        changedFiles: unexpected("repository.changedFiles"),
        message: unexpected("repository.message"),
        mentioning: unexpected("repository.mentioning"),
        importWork: unexpected("repository.importWork"),
      },
      forge: {
        create: (request) => this.create.request(structuredClone(request)),
        find: unexpected("forge.find"),
        read: unexpected("forge.read"),
        update: unexpected("forge.update"),
      },
      transfer: {
        upload: (destination, archive) => this.upload.request({ destination: structuredClone(destination), archive }),
        download: unexpected("transfer.download"),
      },
      environment: {
        prepare: (request) => this.prepare.request(structuredClone(request)),
        restoreSession: unexpected("environment.restoreSession"),
        reserve: (request) => this.reserve.request(structuredClone(request)),
        begin: (run) => {
          this.trace.push({ kind: "began", run });
          if (this.#runs.has(run)) this.#refuse("a second environment.begin of a run");
          const isRecorded = [...this.#journal.values()].some(
            ({ jobRun, publishingRun }) => jobRun?.ref === run || publishingRun?.ref === run,
          );
          if (!isRecorded) this.violations.push("a run began before the journal had it");
          const events = new Stream<AgentEvent>();
          this.#runs.set(run, events);
          return events;
        },
        lastWrite: unexpected("environment.lastWrite"),
        abort: unexpected("environment.abort"),
        stop: async (run) => {
          await this.stop.request(run);
          this.#stopped.add(run);
          this.#runs.get(run)?.end();
        },
        snapshot: (execution) => this.snapshot.request(execution),
        facts: unexpected("environment.facts"),
        compare: unexpected("environment.compare"),
        inspect: (execution, baseline) => this.inspect.request({ execution, baseline }),
        reset: unexpected("environment.reset"),
        checkout: unexpected("environment.checkout"),
        transcript: (execution, session) => this.transcript.request({ execution, session }),
        exportWork: (execution, base, head) => this.exportWork.request({ execution, base, head }),
        destroy: async (execution) => void (await this.destroy.request(execution)),
      },
    };
  }

  /** Carries text between the two applications. */
  async #connect(token: string): Promise<ControlConnection> {
    this.tokens.push(token);
    const toWorker = new Stream<string>();
    const session = await this.control.connect(token, {
      origin: this.#settings.origin,
      send: (message) => {
        this.notifications.push({ at: this.time.now(), text: message });
        this.trace.push({ kind: "notified", at: this.time.now() });
        toWorker.push(message);
      },
      close: () => toWorker.end(),
    });
    if (!session) throw new Error("the control plane does not know the token");
    this.trace.push({ kind: "connected" });

    const answer = async (frame: Frame): Promise<void> => {
      const { method, id, text } = frame;
      const reply = await session.receive(text);
      if (reply === null) throw new Error(`no reply to ${method}`);
      this.#replies.set(id, reply);
      this.trace.push({ kind: "generated", method, id });
      const deliver = (): void => {
        this.trace.push({ kind: "delivered", method, id });
        toWorker.push(reply);
      };
      const hold = this.#holds.get(method);
      this.#holds.delete(method);
      if (hold) hold(id, deliver);
      else deliver();
    };
    return {
      incoming: toWorker,
      send: (text) => {
        const frame: Omit<Frame, "text"> = JSON.parse(text);
        this.#frames.push({ ...frame, text });
        this.trace.push({ kind: "sent", method: frame.method, id: frame.id });
        answer({ ...frame, text }).catch((error: Error) => this.#failures.push(error));
      },
      close: () => {
        session.disconnect();
        toWorker.end();
      },
    };
  }

  /** The requests that the worker has sent with this method. */
  sent(method: WorkerMethod): readonly object[] {
    return this.#frames.filter((frame) => frame.method === method).map(({ params }) => params);
  }

  /** The reply to the last request with this method, checked against the contract. */
  replyTo<M extends WorkerMethod>(method: M): Result<M> {
    const frame = this.#frames.findLast((sent) => sent.method === method);
    const text = frame && this.#replies.get(frame.id);
    if (!frame || text === undefined) throw this.failure(`there is no reply to ${method}`);
    const response = parseResponse(method, text, inspectRequest(frame.text), "websocket");
    if (response.kind === "refusal") throw this.failure(`${method} was refused: ${response.refusal.message}`);
    return response.result;
  }

  /** Holds back the reply to the next request with this method. */
  holdReply<M extends WorkerMethod>(method: M): HeldReply<M> {
    let release: (() => void) | null = null;
    let isDelivered = false;
    this.#holds.set(method, (_id, deliver) => {
      release = deliver;
    });
    const deliver = (): void => {
      if (!release || isDelivered) throw this.failure(`there is no held reply to ${method}`);
      isDelivered = true;
      release();
    };
    return { result: () => this.replyTo(method), deliver };
  }

  /** Delivers this reply as soon as nothing else can happen without it, and not before. */
  releaseWhenBlocked(reply: HeldReply<WorkerMethod>): void {
    this.#barrier = reply;
  }

  async admin<M extends AdminMethod>(method: M, params: Params<M>): Promise<Result<M>> {
    this.#adminCalls += 1;
    return this.#admin.call(method, params, `admin-${this.#adminCalls}`);
  }

  eventsOf(run: RunRef): Stream<AgentEvent> {
    const events = this.#runs.get(run);
    if (!events) throw this.failure("the run has not begun");
    return events;
  }

  /** Lets both applications do all that they can at the present time. */
  async settle(): Promise<void> {
    do {
      // Every continuation of a promise runs before the next task.
      const { promise, resolve } = Promise.withResolvers<null>();
      setImmediate(() => resolve(null));
      await promise;
      const [failure] = this.#failures;
      if (failure) throw this.failure(failure.message);
    } while (this.time.runNext(this.time.now()));
  }

  async advanceTo(instant: Date): Promise<void> {
    await this.settle();
    while (this.time.runNext(instant)) await this.settle();
    this.time.moveTo(instant);
    await this.settle();
  }

  /** What the worker does next when everything that it waits for in the present state is given to it. */
  #goOn(wanted: string): void {
    const save = this.save.pending.shift();
    if (save) return save.complete(null);
    const barrier = this.#barrier;
    if (!barrier) throw this.failure(wanted);
    this.#barrier = null;
    this.requireNone("the worker should only wait for a held reply");
    barrier.deliver();
  }

  /** The next request of this kind, which stays held. Saves that nobody has asked about are completed on the way to it. */
  async next<A, T>(port: Port<A, T>): Promise<Effect<A, T>> {
    for (;;) {
      await this.settle();
      const effect = port.pending.shift();
      if (effect) return effect;
      this.#goOn(`${port.name} was not requested`);
    }
  }

  /** The next save of a record like this, which stays held. Others are completed. */
  async nextSave(what: string, accepts: (record: ExecutionRecord) => boolean): Promise<Effect<ExecutionRecord, null>> {
    for (;;) {
      await this.settle();
      const save = this.save.pending[0];
      if (save && accepts(save.args)) return this.next(this.save);
      this.#goOn(`no save has ${what}`);
    }
  }

  /** Fails when any effect is requested, or one of these reports was sent, while something else is held. */
  async nothingElse(held: string, ...unsent: readonly WorkerMethod[]): Promise<void> {
    await this.settle();
    for (const method of unsent) if (this.sent(method).length > 0) throw this.failure(`${method} was sent while ${held} is held`);
    this.requireNone(`while ${held} is held`);
  }

  /** Like `nothingElse`, for journal writes too, which stay held here. Returns how many there are. */
  async heldSaves(held: string): Promise<number> {
    await this.settle();
    const saves = this.save.pending.splice(0);
    this.requireNone(`while ${held} is held`);
    this.save.pending.push(...saves);
    return saves.length;
  }

  /** Completes the journal writes that are held, and those that follow from that. Returns how many there were. */
  async finishSaves(): Promise<number> {
    let count = 0;
    for (;;) {
      await this.settle();
      const save = this.save.pending.shift();
      if (!save) return count;
      save.complete(null);
      count += 1;
    }
  }

  requireNone(when: string): void {
    const names = this.#ports.filter(({ pending }) => pending.length > 0).map(({ name }) => name);
    if (names.length > 0) throw this.failure(`${names.join(", ")} requested: ${when}`);
  }

  /** Where in the trace something has first happened. */
  positionOf(what: string, accepts: (entry: Entry) => boolean): number {
    const position = this.trace.findIndex(accepts);
    if (position === -1) throw this.failure(`it has not happened that ${what}`);
    return position;
  }

  failure(message: string): Error {
    return new Error(`${message}\nTrace:\n${this.trace.map((entry) => `  ${describe(entry)}`).join("\n")}`);
  }
}
