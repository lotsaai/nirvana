import { afterEach, expect } from "bun:test";
import { gitRef } from "@nirvana/wire";
import type {
  AgentEvent,
  BranchName,
  Execution,
  ExecutionId,
  Job,
  JobCreateParams,
  JobCreateTarget,
  JobId,
  JobStatus,
  WorkerId,
  WorkerMethod,
  WorkerTags,
} from "@nirvana/wire";
import { createWorker, type Worker as Application } from "@nirvana/worker";
import { type Checkpoint, unpackCheckpoint } from "./checkpoint.ts";
import { Remote } from "./commits.ts";
import { PullRequests } from "./forge.ts";
import { Network } from "./link.ts";
import { Machine, type ObservedTransfer } from "./machine.ts";
import { type PlaneOptions, startPlane, TAGS } from "./plane.ts";
import { type ExecutionScript, SCRIPT } from "./script.ts";

const TERMINAL: readonly JobStatus[] = ["completed", "failed", "cancelled", "input_required"];
/** Only a defective worker gets one of these (docs/design/v0.md, 5.4). */
const DEFECTS: readonly number[] = [-32700, -32600, -32601, -32602, -32004, -32005];

export interface WorkerOptions {
  readonly script?: readonly ExecutionScript[];
  readonly tags?: WorkerTags;
  readonly capacity?: number;
  readonly version?: string;
  readonly retryDelayMs?: number;
  readonly httpTimeoutMs?: number;
  readonly claimIntervalMs?: number;
  /** Installs the faults that hit the worker from its start. */
  readonly faults?: (worker: Worker) => void;
}

type JobSettings = Partial<
  Pick<JobCreateParams, "prompt" | "model" | "thinking_effort" | "priority" | "weight" | "idle_timeout" | "required_tags">
>;

/** One worker with its machine, its network and the process that runs now. */
export interface Worker {
  readonly id: WorkerId;
  readonly machine: Machine;
  readonly network: Network;
  readonly daemon: {
    /** Tells the worker to stop, and waits until it has. */
    stop(): Promise<void>;
    /** Ends the process at once. What it has not completed is lost. */
    kill(): void;
    /** Starts another process on what the machine still has. */
    restart(options?: { readonly isOffline?: boolean }): Promise<void>;
  };
}

/** Starts worlds for the tests of a file. After each test, nothing in them may have gone wrong unnoticed. */
export function useWorlds() {
  const checks: (() => Promise<void>)[] = [];
  afterEach(async () => {
    async function drain(): Promise<void> {
      const check = checks.pop();
      if (!check) return;
      try {
        await check();
      } finally {
        await drain();
      }
    }
    await drain();
  });

  /** Everything that workers depend on, for one test: a control plane, a repository and a forge. */
  return async function startWorld(options: PlaneOptions = {}) {
    const { leaseTtlSeconds = 2 } = options;
    const plane = await startPlane({ notifyIntervalSeconds: 1, ...options, leaseTtlSeconds });
    const { time, control, admin, storage, messages } = plane;
    const remote = new Remote();
    const base = remote.seed({ "a.txt": "base\n", "old.txt": "old\n", ".gitignore": "*.log\n" });
    const forge = new PullRequests(remote);
    const workers: Worker[] = [];
    const running = new Set<Application>();
    /** Those whose worker process was killed, and not started again. */
    const abandoned = new Set<Machine>();
    checks.push(async () => {
      for (const application of running) await drive(application.stop());
      for (const machine of abandoned) machine.shutDown();
      await time.settle();
      expect(workers.flatMap(({ machine }) => machine.problems)).toEqual([]);
      expect(workers.flatMap(({ network }) => network.refusals).filter(({ code }) => DEFECTS.includes(code))).toEqual([]);
      expect(workers.flatMap(({ machine }) => machine.alive())).toEqual([]);
    });

    /** Lets time pass from one event to the next until the condition holds. */
    async function until<T>(what: string, find: () => Promise<T | null> | T | null, timeoutMs = 15_000): Promise<T> {
      const deadline = new Date(time.now().getTime() + timeoutMs);
      for (;;) {
        await time.settle();
        const found = await find();
        if (found !== null) return found;
        // The condition can have asked for something that a worker has begun to work on.
        if (time.isBusy) continue;
        if (!time.runNext(deadline)) {
          const said = [...messages.entries.map(({ message }) => message), ...workers.flatMap((w) => w.machine.problems)].join("\n");
          throw new Error(`not within ${timeoutMs} ms: ${what}\n${said}`);
        }
      }
    }
    /** Lets time pass until the promise has settled. */
    async function drive<T>(promise: Promise<T>): Promise<T> {
      const settled = { is: false };
      const watched = promise.finally(() => {
        settled.is = true;
      });
      watched.catch(() => {});
      await until("the end of a call", () => (settled.is ? true : null));
      return watched;
    }

    async function startWorker(given: WorkerOptions = {}): Promise<Worker> {
      const {
        script = SCRIPT,
        tags = TAGS,
        capacity = 5,
        version = "1",
        retryDelayMs = 20,
        httpTimeoutMs = 1000,
        claimIntervalMs = 200,
      } = given;
      const name = `w${workers.length + 1}`;
      const { worker_id: id, token } = await admin.call("worker_add", { host: name });
      const network = new Network(control, time);
      const machine = new Machine({ name, script, time, remote, forge, storage, network, messages });
      const settings = {
        token,
        version,
        tags,
        agents: tags.agents,
        capacity,
        retry: { timeout: httpTimeoutMs, delay: retryDelayMs },
        claimInterval: claimIntervalMs,
      };
      const process: { application: Application | null; kill: () => void } = { application: null, kill: () => {} };
      const start = async (isOffline = false): Promise<void> => {
        abandoned.delete(machine);
        const { effects, kill } = machine.boot();
        const application = createWorker(settings, effects);
        Object.assign(process, { application, kill });
        running.add(application);
        const before = network.callsOf("worker_subscribe").length;
        application.start();
        if (isOffline) return time.settle();
        await until("the registration of the worker", () =>
          network
            .callsOf("worker_subscribe")
            .slice(before)
            .some(({ refusal }) => refusal === null)
            ? true
            : null,
        );
      };
      const leave = (): Application => {
        const { application } = process;
        if (!application) throw new Error("the worker does not run");
        running.delete(application);
        process.application = null;
        return application;
      };
      const worker: Worker = {
        id,
        machine,
        network,
        daemon: {
          stop: () => drive(leave().stop()),
          kill() {
            leave();
            process.kill();
            abandoned.add(machine);
          },
          restart: ({ isOffline } = {}) => start(isOffline),
        },
      };
      workers.push(worker);
      given.faults?.(worker);
      await start();
      return worker;
    }

    const create = async (target: JobCreateTarget = { base_ref: gitRef("main") }, settings: JobSettings = {}): Promise<JobId> =>
      (await admin.call("job_create", { title: "Title", prompt: "Do it", repo: remote.url, ...settings, ...target })).job_id;
    const get = (job_id: JobId) => admin.call("job_get", { job_id });
    /** The job when it has ended, with the execution that ended it. */
    const settled = (
      job_id: JobId,
      timeoutMs?: number,
    ): Promise<{ readonly job: Job; readonly executions: readonly Execution[]; readonly last: Execution }> =>
      until(
        `end of job ${job_id}`,
        async () => {
          const { job, executions } = await get(job_id);
          const last = executions.at(-1);
          return TERMINAL.includes(job.status) && last ? { job, executions, last } : null;
        },
        timeoutMs,
      );
    const statusIs = (job_id: JobId, status: JobStatus): Promise<true> =>
      until(`${status} of job ${job_id}`, async () => ((await get(job_id)).job.status === status ? true : null));
    /** The execution that a worker got for the job. */
    const executionOf = (job_id: JobId, nth = 1): Promise<Execution> =>
      until(`execution ${nth} of job ${job_id}`, async () => (await get(job_id)).executions[nth - 1] ?? null);
    /** The nth call of this method. */
    const callOf = <M extends WorkerMethod>({ network }: Worker, method: M, nth = 1) =>
      until(`call ${nth} of ${method}`, () => network.callsOf(method)[nth - 1] ?? null);
    const transferOf = ({ machine }: Worker, operation: ObservedTransfer["operation"], nth = 1) =>
      until(`${operation} ${nth}`, () => machine.transfers.filter((transfer) => transfer.operation === operation)[nth - 1] ?? null);
    /** Nothing of these executions is left on any machine. */
    const expectGone = async (...executions: readonly ExecutionId[]): Promise<void> => {
      for (const execution of executions) {
        await until("the end of what an execution had", () => (workers.some(({ machine }) => machine.holds(execution)) ? null : true));
      }
    };
    return {
      ...plane,
      remote,
      base,
      forge,
      workers,
      until,
      startWorker,
      joinByHand: () => plane.join(),
      create,
      get,
      settled,
      statusIs,
      executionOf,
      async expireLease(job: JobId) {
        const { last_activity_at } = await until("the latest execution", async () => (await get(job)).executions.at(-1) ?? null);
        await plane.reach(Date.parse(last_activity_at) + leaseTtlSeconds * 1000);
      },
      callOf,
      transferOf,
      expectGone,
    };
  };
}

/** The checkpoint that a worker has stored. */
export const checkpointOf = ({ machine }: Worker, execution: ExecutionId): Promise<Checkpoint> =>
  unpackCheckpoint(machine.uploaded(execution));

/** The transcript as text, by event type. */
export const eventsOf = ({ transcript }: Checkpoint): AgentEvent["type"][] =>
  [...transcript]
    .filter(([path]) => path.endsWith(".jsonl"))
    .flatMap(([, bytes]) =>
      Buffer.from(bytes)
        .toString()
        .trimEnd()
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line): AgentEvent => JSON.parse(line))
        .map(({ type }) => type),
    );

export const methodsOf = ({ network }: Worker, connection?: number): string[] =>
  network.calls.filter((call) => connection === undefined || call.connection === connection).map(({ method }) => method);

/** The branch of a job that names none. Its name has no meaning, so it is what the worker reported. */
export function branchIn({ workspace }: Execution): BranchName {
  if (!workspace) throw new Error("the execution has not started");
  return workspace.branch;
}

export const textOf = (bytes: Uint8Array | null): string | null => (bytes === null ? null : Buffer.from(bytes).toString());

/** A promise that the test settles. */
export const gate = (): PromiseWithResolvers<null> => Promise.withResolvers<null>();
export const FOREVER: Promise<null> = gate().promise;
