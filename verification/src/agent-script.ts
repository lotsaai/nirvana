import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeDef, parseAgentCommand, parseDef } from "@nirvana/wire";
import type { AgentEvent, AgentRunCommand, DefName, ExecutionId, GitRef } from "@nirvana/wire";
import { Validator, type XSchema } from "typebox/schema";
import schema from "../../docs/design/wire-v0.schema.json" with { type: "json" };

/** The executable for NIRVANA_AGENT_BIN. */
export const SCRIPTED_AGENT = join(import.meta.dir, "scripted-agent.ts");

type AgentRole = AgentRunCommand["role"];
type FinalEvent = Extract<AgentEvent, { readonly type: "question" | "result" }>;
/** `session_started` is not in here: it comes with a session. */
export type ProgressEvent = Exclude<AgentEvent, FinalEvent | { readonly status: "session_started" }>;

export type AgentStep =
  /** For a run in mode `start`. A resumed run loads and reports its session by itself, before its first step. */
  | { readonly kind: "start_session"; readonly session_id: string; readonly is_saved: boolean }
  | { readonly kind: "emit"; readonly event: ProgressEvent }
  /** Writes a file of the workspace. After a commit, it is what a publisher forgot to commit. */
  | { readonly kind: "write_file"; readonly path: string; readonly content: string }
  /** Deletes a file of the workspace. Before a commit of a publisher, it is a deletion that is not allowed. */
  | { readonly kind: "delete_file"; readonly path: string }
  /** Waits for `steer`. See `recordedSteers`. */
  | { readonly kind: "await_steer" }
  /** Starts a process that outlives the agent, outside of its process group. */
  | { readonly kind: "spawn_detached" }
  /** Starts a process in the process group of the agent that outlives it, without its environment. */
  | { readonly kind: "spawn_unmarked" }
  /** Like `spawn_detached`, with nothing in its environment but the execution and the PATH. */
  | { readonly kind: "spawn_stripped" }
  /** Adds to the session file for this long, and reports nothing. */
  | { readonly kind: "write_session"; readonly for_ms: number }
  /** Writes one more file next to the session file, as a harness does that keeps the output of its tools. */
  | { readonly kind: "write_session_file"; readonly path: string; readonly content: string }
  /** Writes a file of the workspace that cannot be compressed. */
  | { readonly kind: "write_random"; readonly path: string; readonly mib: number }
  /** Publisher: commits everything, with the message above the trailer, unless `trailer` is false. */
  | { readonly kind: "commit"; readonly message: string; readonly trailer?: boolean }
  /**
   * Publisher: merges a competing commit. The worker must have fetched it: `theirs` is a ref or a commit id that the
   * repository of the workspace already has.
   */
  | {
      readonly kind: "merge";
      readonly theirs: GitRef;
      /** Null leaves the conflicts in the workspace, and the merge without a commit. */
      readonly commit: MergeCommit | null;
    };

export interface MergeCommit {
  /** Comes above the trailer, unless `trailer` is false. */
  readonly message: string;
  /** The merged contents of the files with a conflict. A conflict without one is an error of the script. */
  readonly resolutions: Readonly<Record<string, string>>;
  readonly trailer?: boolean;
}

export type AgentEnd =
  | { readonly kind: "emit"; readonly event: FinalEvent }
  /** Is silent until `abort`. After a `tool_call` without a `tool_result`, it is that tool that hangs. */
  | {
      readonly kind: "hang";
      readonly ignores_abort?: boolean;
      /** Reports this error when it gets SIGTERM, as a harness does whose request is cut off. */
      readonly error_on_sigterm?: string;
    }
  | { readonly kind: "exit"; readonly code: number }
  | { readonly kind: "sigkill" };

export interface AgentRun {
  readonly steps: readonly AgentStep[];
  readonly end: AgentEnd;
}

export interface ExecutionScript {
  readonly role: AgentRole;
  /** The execution that does the work, also for its publisher. `any` is used by those without a script of their own. */
  readonly execution: ExecutionId | "any";
  /** What the first, the second and each further run does. A run that is not listed is an error. */
  readonly runs: readonly AgentRun[];
}

export interface AgentScript {
  /** Where the agent records its runs. They survive a crash. */
  readonly state_dir: string;
  readonly scripts: readonly ExecutionScript[];
  /** The port of the `ProcessWatch` that has to know the agent, and what it leaves behind. */
  readonly watch_port?: number;
}

/** Linux allows 128 KiB for one environment variable. A longer config is in a file, whose path follows an `@`. */
const MAX_INLINE_BYTES = 100_000;

/** The value of NIRVANA_AGENT_CONFIG. */
export function agentConfig(script: AgentScript): string {
  const config = JSON.stringify(script);
  parseAgentScript(config);
  if (Buffer.byteLength(config) < MAX_INLINE_BYTES) return config;
  mkdirSync(script.state_dir, { recursive: true });
  const file = join(script.state_dir, "script.json");
  writeFileSync(file, config);
  return `@${file}`;
}

const scriptKey = (role: AgentRole, execution: ExecutionId): string => `${role}-${execution}`;

/**
 * What a run belongs to. A publisher belongs to the execution whose work it publishes: after a takeover, the count and
 * the script of the first publisher go on.
 */
const runKey = (command: AgentRunCommand): string =>
  scriptKey(command.role, command.role === "publishing" ? command.work_execution_id : command.execution_id);

/** Records a run before it does anything, and returns what it has to do. */
export function beginRun({ state_dir, scripts }: AgentScript, command: AgentRunCommand): AgentRun {
  const key = runKey(command);
  const count = claimRun(state_dir, key, command);

  const ofRole = scripts.filter(({ role }) => role === command.role);
  const script =
    ofRole.find(({ role, execution }) => execution !== "any" && scriptKey(role, execution) === key) ??
    ofRole.find(({ execution }) => execution === "any");
  if (!script) throw new Error(`no script for ${key}`);
  const run = script.runs[count - 1];
  if (!run) throw new Error(`run ${count} of ${key} is not in the script, which has ${script.runs.length}`);
  return run;
}

const runFile = (stateDir: string, key: string, count: number): string => join(stateDir, `${key}.${count}.json`);

/** Records a run under the first number that is free, and returns that number. Runs that overlap cannot get the same one. */
function claimRun(stateDir: string, key: string, command: AgentRunCommand): number {
  const record = `${encodeDef("AgentCommand", command)}\n`;
  mkdirSync(stateDir, { recursive: true });
  for (let count = 1; ; count += 1) {
    try {
      writeFileSync(runFile(stateDir, key, count), record, { flag: "wx" });
      return count;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
}

/** The commands that started the runs of an execution, or of its publishers, in order. */
export function recordedRuns(stateDir: string, role: AgentRole, execution: ExecutionId): AgentRunCommand[] {
  const runs: AgentRunCommand[] = [];
  for (let count = 1; ; count += 1) {
    const file = runFile(stateDir, scriptKey(role, execution), count);
    const record = existsSync(file) ? readFileSync(file, "utf8") : "";
    // Without its line break, the record is still being written.
    if (!record.endsWith("\n")) return runs;
    const command = parseAgentCommand(record);
    if (command.type !== "run") throw new Error(`${file} does not record a run`);
    runs.push(command);
  }
}

const linesOf = (file: string): string[] => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);

const steerFile = (stateDir: string, key: string): string => join(stateDir, `${key}.steers.jsonl`);

/** A steer is not progress, so it must not touch the session file, from which the worker sees a hang. */
export function recordSteer(stateDir: string, command: AgentRunCommand, message: string): void {
  appendFileSync(steerFile(stateDir, runKey(command)), `${JSON.stringify(message)}\n`);
}

/** What `await_steer` received in the runs of an execution, or of its publishers, in order. */
export const recordedSteers = (stateDir: string, role: AgentRole, execution: ExecutionId): string[] =>
  linesOf(steerFile(stateDir, scriptKey(role, execution))).map((line) => parseDef("NonEmptyString", line));

type Shape = Readonly<Record<string, object>>;

const TEXT = { type: "string" };
const refTo = (def: DefName) => ({ $ref: `#/$defs/${def}` });
const closed = (required: Shape, optional: Shape = {}) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(required),
  properties: { ...required, ...optional },
});

/**
 * An object whose `kind` decides what else it has. Each kind is an implication, and not one of the choices of a `oneOf`:
 * the errors are then about the kind that is given, and not about all the others.
 */
const byKind = <K extends string>(shapes: Readonly<Record<K, readonly [required: Shape, optional?: Shape]>>) => ({
  type: "object",
  required: ["kind"],
  properties: { kind: { enum: Object.keys(shapes) } },
  allOf: Object.entries<readonly [Shape, Shape?]>(shapes).map(([kind, [required, optional]]) => ({
    anyOf: [{ properties: { kind: { not: { const: kind } } } }, closed({ kind: { const: kind }, ...required }, optional)],
  })),
});

const FINAL_TYPES = ["question", "result"] as const satisfies readonly FinalEvent["type"][];
const progressEvent = {
  allOf: [refTo("AgentEvent"), { properties: { type: { not: { enum: FINAL_TYPES } }, status: { not: { const: "session_started" } } } }],
};
const finalEvent = { allOf: [refTo("AgentEvent"), { properties: { type: { enum: FINAL_TYPES } } }] };

const step = byKind<AgentStep["kind"]>({
  start_session: [{ session_id: refTo("NonEmptyString"), is_saved: { type: "boolean" } }],
  emit: [{ event: progressEvent }],
  write_file: [{ path: TEXT, content: TEXT }],
  delete_file: [{ path: TEXT }],
  await_steer: [{}],
  spawn_detached: [{}],
  spawn_unmarked: [{}],
  spawn_stripped: [{}],
  write_session: [{ for_ms: { type: "integer", minimum: 0 } }],
  write_session_file: [{ path: TEXT, content: TEXT }],
  write_random: [{ path: TEXT, mib: { type: "integer", minimum: 1 } }],
  commit: [{ message: TEXT }, { trailer: { type: "boolean" } }],
  merge: [
    {
      theirs: refTo("NonEmptyString"),
      commit: {
        anyOf: [
          { type: "null" },
          closed({ message: TEXT, resolutions: { type: "object", additionalProperties: TEXT } }, { trailer: { type: "boolean" } }),
        ],
      },
    },
  ],
});
const end = byKind<AgentEnd["kind"]>({
  emit: [{ event: finalEvent }],
  hang: [{}, { ignores_abort: { type: "boolean" }, error_on_sigterm: TEXT }],
  exit: [{ code: { type: "integer", minimum: 0, maximum: 255 } }],
  sigkill: [{}],
});

const listOf = (items: object) => ({ type: "array", items });
const agentScript = new Validator<XSchema, AgentScript>(
  {},
  {
    $defs: schema.$defs,
    ...closed(
      {
        state_dir: refTo("NonEmptyString"),
        scripts: listOf(
          closed({
            role: { enum: ["job", "publishing"] },
            execution: { anyOf: [{ const: "any" }, refTo("UuidV7")] },
            runs: listOf(closed({ steps: listOf(step), end })),
          }),
        ),
      },
      { watch_port: { type: "integer" } },
    ),
  },
);

export function parseAgentScript(config: string): AgentScript {
  try {
    const value = JSON.parse(config.startsWith("@") ? readFileSync(config.slice(1), "utf8") : config);
    if (agentScript.Check(value)) return value;
    const problems = agentScript.Errors(value)[1].map(({ instancePath, message }) => `${instancePath || "/"} ${message}`);
    throw new Error(`NIRVANA_AGENT_CONFIG: ${problems.join("; ")}`);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error("NIRVANA_AGENT_CONFIG: not JSON", { cause: error });
    throw error;
  }
}
