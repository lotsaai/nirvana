import { type transformITFValue, defineDriver, run, stateCheck, StateMismatchError } from "@firfi/quint-connect";
import { isDeepStrictEqual } from "node:util";

export const scenarios = ["renewFirstTest", "claimFirstTest", "lostFinishTest"] as const;
export type Scenario = (typeof scenarios)[number];
export const applicationScenarios = [
  ...scenarios,
  "startedRetryTest",
  "independentClaimTest",
  "publicationTest",
  "earlyConfirmationTest",
  "pushWithoutCheckpointTest",
  "earlyPushTest",
  "confirmationBeforePushTest",
  "checkpointWithoutPublicationTest",
  "refusedRenewalTest",
  "guardsTest",
  "expiryTest",
  "cancelTest",
  "delayedStartTest",
  "cancelBeforeStartTest",
  "deleteTest",
  "earlyFinishTest",
  "missingFileTest",
  "lateCancelTest",
  "extraPayloadTest",
  "rerunTest",
  "completeTest",
  "questionTest",
  "missingPushTest",
  "afterFailureTest",
  "fallbackTest",
  "wrongCheckpointTest",
  "confirmedTakeoverTest",
  "takeoverTest",
] as const;
type ReplayScenario = (typeof applicationScenarios)[number];
export const generators = ["generated", "traffic", "publishTraffic"] as const;
type Generator = (typeof generators)[number];
export const generatedTraces = 20;
export const maxSteps = 40;
const snapshotCounts: Record<ReplayScenario, number> = {
  renewFirstTest: 7,
  claimFirstTest: 8,
  lostFinishTest: 4,
  startedRetryTest: 5,
  independentClaimTest: 6,
  publicationTest: 12,
  earlyConfirmationTest: 5,
  earlyPushTest: 5,
  confirmationBeforePushTest: 7,
  checkpointWithoutPublicationTest: 6,
  pushWithoutCheckpointTest: 6,
  refusedRenewalTest: 4,
  guardsTest: 10,
  expiryTest: 9,
  cancelTest: 6,
  delayedStartTest: 6,
  cancelBeforeStartTest: 5,
  deleteTest: 3,
  earlyFinishTest: 8,
  missingFileTest: 6,
  lateCancelTest: 8,
  extraPayloadTest: 5,
  rerunTest: 13,
  completeTest: 10,
  questionTest: 9,
  missingPushTest: 10,
  afterFailureTest: 8,
  fallbackTest: 10,
  wrongCheckpointTest: 9,
  confirmedTakeoverTest: 11,
  takeoverTest: 14,
};

type Operation =
  | "Claim"
  | "Start"
  | "Renew"
  | "Finish"
  | "Publish"
  | "Pushed"
  | "Published"
  | "Read"
  | "Upload"
  | "Inspect"
  | "Cancel"
  | "Delete";
export type Command =
  | { readonly kind: "Reset" | "Tick" }
  | { readonly kind: "Rpc"; op: Operation; worker: bigint; token: bigint; delivered: boolean; variant: string };

export type Lease = {
  readonly owner: bigint;
  readonly token: bigint;
  readonly eid: bigint;
  readonly deadline: bigint;
  readonly release: string;
  readonly session?: { agent: string; id: string };
  readonly result?: string;
  readonly recovery?: { origin: bigint };
  readonly publishing?: true;
  readonly pushed?: { branch: string; commit: string };
  readonly published?: { branch: string; commit: string; pr: string };
};
export type Observation = {
  readonly now: bigint;
  readonly code: string;
  readonly received: boolean;
  readonly phase: string;
  readonly latest: Lease;
  readonly prior: readonly Lease[];
  readonly settlements: bigint;
  readonly checkpoints: readonly bigint[];
  readonly question?: { origin: bigint; text: string; commit: string };
  readonly source?: bigint;
};

// Only commands cross the target boundary. The target must obtain its own observations.
export type Target = (input: Command) => Observation | Promise<Observation>;

type DecodedITF = ReturnType<typeof transformITFValue>;
type ITFRecord = { readonly [key: string]: DecodedITF };

function isRecord(x: DecodedITF): x is ITFRecord {
  if (typeof x !== "object" || x === null) return false;
  const prototype = Object.getPrototypeOf(x);
  return prototype === Object.prototype || prototype === null;
}

function record(x: DecodedITF): ITFRecord {
  if (!isRecord(x)) throw new Error("Expected a record");
  return x;
}
function integer(x: DecodedITF) {
  if (typeof x !== "bigint") throw new Error("Expected ITF integer");
  return x;
}
function flag(x: DecodedITF) {
  if (typeof x !== "boolean") throw new Error("Expected boolean");
  return x;
}
function text(x: DecodedITF) {
  if (typeof x !== "string") throw new Error("Expected string");
  return x;
}
function operation(x: DecodedITF): Operation {
  const op = record(x).tag;
  if (op === "Claim" || op === "Start" || op === "Renew" || op === "Finish" || op === "Publish" || op === "Pushed" || op === "Published")
    return op;
  if (op === "Read" || op === "Upload" || op === "Inspect" || op === "Cancel" || op === "Delete") return op;
  throw new Error("Unsupported operation");
}

function lease(x: DecodedITF): Lease {
  const a = record(x);
  const confirmation = record(a.published);
  const pushed = record(a.pushed);
  const recovery = record(a.recovery);
  const pr = integer(confirmation.pr);
  if (pr !== 0n && pr !== 1n) throw new Error("Unmapped PR");
  if (flag(a.started) && (integer(a.sid) !== 99n || integer(a.agent) !== 1n)) throw new Error("Unmapped session");
  return {
    owner: integer(a.owner),
    token: integer(a.token),
    eid: integer(a.eid),
    deadline: integer(a.deadline),
    release: text(record(a.release).tag),
    ...(flag(a.started) ? { session: { agent: "pi", id: "session" } } : {}),
    ...(flag(a.result) ? { result: text(record(a.reason).tag) } : {}),
    ...(integer(recovery.origin) === 0n ? {} : { recovery: { origin: integer(recovery.origin) } }),
    ...(flag(a.publishing) ? { publishing: true as const } : {}),
    ...(integer(pushed.branch) === 0n ? {} : { pushed: publication(pushed) }),
    ...(pr === 0n ? {} : { published: { ...publication(confirmation), pr: "https://example.org/repo/pull/1" } }),
  };
}
function publication(value: ITFRecord) {
  const branch = integer(value.branch);
  const commit = integer(value.commitId);
  if (branch !== 1n || (commit !== 10n && commit !== 11n)) throw new Error("Unmapped publication");
  return { branch: "b", commit: (commit === 10n ? "b" : "c").repeat(40) };
}
function observe(raw: DecodedITF): Observation {
  const s = record(raw);
  const job = record(s["Replay::Ledger::job"]);
  const phase = record(job.phase);
  if (!Array.isArray(job.prior)) throw new Error("Missing lease history");
  const final = record(job.finalData);
  const objects = s["Replay::Ledger::objects"];
  if (!(objects instanceof Set)) throw new Error("Missing checkpoint set");
  if (flag(job.comment) && (integer(final.body) !== 11n || (integer(final.commitId) !== 10n && integer(final.commitId) !== 42n)))
    throw new Error("Unmapped question");
  return {
    ...(flag(job.comment)
      ? {
          question: {
            origin: integer(final.origin),
            text: "Which branch?",
            commit: (integer(final.commitId) === 42n ? "a" : "b").repeat(40),
          },
        }
      : {}),
    ...(integer(job.source) === 0n ? {} : { source: integer(job.source) }),
    now: integer(s["Replay::Ledger::now"]),
    code: text(record(s["Replay::Ledger::answer"]).code),
    received: flag(s["Replay::Ledger::received"]),
    phase: phase.tag === "Ended" ? `Ended(${text(record(phase.value).tag)})` : text(phase.tag),
    latest: lease(job.latest),
    prior: job.prior.map(lease),
    settlements: integer(job.settlements),
    checkpoints: Array.from(objects, integer).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
  };
}

type PickSchema<T> = {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly types?: { readonly input: DecodedITF; readonly output: T };
    validate(x: DecodedITF): { value: T } | { issues: { message: string }[] };
  };
};

function pick<T>(parse: (x: DecodedITF) => T): PickSchema<T> {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "nirvana",
      validate(x: DecodedITF) {
        try {
          return { value: parse(x) };
        } catch (error) {
          return { issues: [{ message: String(error) }] };
        }
      },
    },
  };
}

type Trace = { sent: number; checked: number; command?: Command; failed?: true };

export async function replay(test: ReplayScenario | Generator, target: Target, traceDir?: string) {
  const seed = "0x103";
  const generated = test === "generated" || test === "traffic" || test === "publishTraffic";
  const expectedTraces = generated ? generatedTraces : 1;
  const expectedStates = generated ? maxSteps + 1 : snapshotCounts[test];
  const traces: Trace[] = [];
  const failures: Error[] = [];
  let currentTrace: Trace | undefined;

  function fail(trace: Trace, cause: Error) {
    trace.failed = true;
    const command = JSON.stringify(trace.command, (_, value) => (typeof value === "bigint" ? value.toString() : value));
    failures.push(new Error(`${test} trace ${traces.length - 1}, step ${trace.sent - 1}: ${command}`, { cause }));
  }

  const driver = defineDriver(
    {
      Reset: {},
      Tick: {},
      Rpc: { op: pick(operation), worker: pick(integer), token: pick(integer), delivered: pick(flag), variant: pick(text) },
    },
    () => {
      const trace: Trace = { sent: 0, checked: 0 };
      currentTrace = trace;
      traces.push(trace);
      let actual: Observation | undefined;
      async function send(input: Command) {
        if ((trace.sent === 0) !== (input.kind === "Reset")) throw new Error("Expected exactly one leading reset");
        trace.sent++;
        if (trace.failed) return;
        trace.command = input;
        try {
          actual = await target(input);
        } catch (error) {
          if (!generated || !(error instanceof Error)) throw error;
          fail(trace, error);
        }
      }
      return {
        config: () => ({ nondetPath: ["command"] }),
        Reset: () => send({ kind: "Reset" }),
        Tick: () => send({ kind: "Tick" }),
        Rpc: (args) => send({ kind: "Rpc", ...args }),
        getState: () => actual,
      };
    },
  );
  const result = await run({
    spec: `${import.meta.dir}/Replay.qnt`,
    ...(generated
      ? {
          generation: { mode: "run" as const },
          init: "reset",
          step: test === "generated" ? "explore" : test,
          nTraces: generatedTraces,
          maxSteps,
          maxSamples: generatedTraces,
          invariants: ["safeApi"],
        }
      : { generation: { mode: "test" as const, test }, maxSamples: 1 }),
    seed,
    backend: "typescript",
    quintBin: "quint",
    traceDir,
    concurrency: 1,
    driver,
    stateCheck: stateCheck<Observation | undefined>(observe, (expected, actual) => {
      const trace = currentTrace;
      if (!trace) throw new Error("Missing replay trace");
      // Connect stops the whole run on `false`; stop only this trace's live
      // commands here, retain its first failure, and fail the batch below.
      if (trace.failed) return true;
      trace.checked++;
      if (isDeepStrictEqual(expected, actual)) return true;
      if (!generated) return false;
      fail(
        trace,
        new StateMismatchError({
          message: `${test} state mismatch (seed ${seed})`,
          traceIndex: traces.length - 1,
          stepIndex: trace.sent - 1,
          expected,
          actual,
          showDiff: true,
        }),
      );
      return true;
    }),
  });
  if (result.tracesReplayed !== expectedTraces || traces.length !== expectedTraces)
    failures.push(new Error(`${test}: expected ${expectedTraces} traces, received ${result.tracesReplayed}`));
  let total = 0;
  traces.forEach((trace, index) => {
    if (trace.sent !== expectedStates || (!trace.failed && trace.checked !== expectedStates))
      failures.push(
        new Error(`${test} trace ${index}: incomplete replay, saw ${trace.sent}, checked ${trace.checked}, expected ${expectedStates}`),
      );
    if (!trace.failed) total += trace.checked;
  });
  if (failures.length) throw new AggregateError(failures, `${test}: ${failures.length} failures; ${total} states in passing traces`);
  return total;
}
