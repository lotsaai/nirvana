import { type transformITFValue, defineDriver, run, stateCheck } from "@firfi/quint-connect";
import { isDeepStrictEqual } from "node:util";

export const scenarios = ["renewFirstTest", "claimFirstTest", "lostFinishTest"] as const;
export type Scenario = (typeof scenarios)[number];
export const applicationScenarios = [...scenarios, "startedRetryTest"] as const;
type ReplayScenario = (typeof applicationScenarios)[number];
const snapshotCounts: Record<ReplayScenario, number> = { renewFirstTest: 7, claimFirstTest: 8, lostFinishTest: 4, startedRetryTest: 5 };

type Operation = "Claim" | "Start" | "Renew" | "Finish";
export type Command =
  | { readonly kind: "Reset" | "Tick" }
  | { readonly kind: "Rpc"; readonly op: Operation; readonly worker: bigint; readonly token: bigint; readonly delivered: boolean };

export type Lease = {
  readonly owner: bigint;
  readonly token: bigint;
  readonly eid: bigint;
  readonly deadline: bigint;
  readonly release: string;
};
export type Observation = {
  readonly now: bigint;
  readonly code: string;
  readonly received: boolean;
  readonly phase: string;
  readonly latest: Lease;
  readonly prior: readonly Lease[];
  readonly settlements: bigint;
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
  if (op === "Claim" || op === "Start" || op === "Renew" || op === "Finish") return op;
  throw new Error("Unsupported operation");
}

// Connect's simple API accepts Standard Schema validators for decoded ITF picks.
type PickSchema<T> = {
  readonly "~standard": {
    readonly types?: { readonly input: DecodedITF; readonly output: T };
    readonly version: 1;
    readonly vendor: string;
    validate(x: DecodedITF): { value: T } | { issues: { message: string }[] };
  };
};

function pick<T>(parse: (x: DecodedITF) => T): PickSchema<T> {
  return {
    "~standard": {
      version: 1,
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
function lease(x: DecodedITF): Lease {
  const a = record(x);
  return {
    owner: integer(a.owner),
    token: integer(a.token),
    eid: integer(a.eid),
    deadline: integer(a.deadline),
    release: text(record(a.release).tag),
  };
}
function observe(raw: DecodedITF): Observation {
  const s = record(raw);
  const job = record(s["Replay::Ledger::job"]);
  const phase = record(job.phase);
  if (!Array.isArray(job.prior)) throw new Error("Missing lease history");
  return {
    now: integer(s["Replay::Ledger::now"]),
    code: text(record(s["Replay::Ledger::answer"]).code),
    received: flag(s["Replay::Ledger::received"]),
    phase: phase.tag === "Ended" ? `Ended(${text(record(phase.value).tag)})` : text(phase.tag),
    latest: lease(job.latest),
    prior: job.prior.map(lease),
    settlements: integer(job.settlements),
  };
}

export async function replay(test: ReplayScenario, target: Target, traceDir?: string) {
  let checked = 0;
  const driver = defineDriver(
    {
      Reset: {},
      Tick: {},
      Rpc: { op: pick(operation), worker: pick(integer), token: pick(integer), delivered: pick(flag) },
    },
    () => {
      let current: Observation | undefined;
      async function send(command: Command) {
        current = await target(command);
      }
      return {
        config: () => ({ nondetPath: ["command"] }),
        Reset: () => send({ kind: "Reset" }),
        Tick: () => send({ kind: "Tick" }),
        Rpc: (args) => send({ kind: "Rpc", ...args }),
        getState() {
          if (!current) throw new Error("Missing initial observation");
          return current;
        },
      };
    },
  );
  const result = await run({
    spec: `${import.meta.dir}/Replay.qnt`,
    generation: { mode: "test", test },
    seed: "0x103",
    maxSamples: 1,
    backend: "typescript",
    quintBin: "quint",
    traceDir,
    driver,
    stateCheck: stateCheck(observe, (expected, actual) => {
      checked++;
      return isDeepStrictEqual(expected, actual);
    }),
  });
  if (result.tracesReplayed !== 1 || checked !== snapshotCounts[test])
    throw new Error(`${test} incomplete replay, checked ${checked} states`);
  return checked;
}
