import { branchName } from "@nirvana/wire";
import type { AgentEvent, AgentRunCommand, ExecutionId, GitRef } from "@nirvana/wire";

type FinalEvent = Extract<AgentEvent, { readonly type: "question" | "result" }>;
type ProgressEvent = Exclude<AgentEvent, FinalEvent | { readonly status: "session_started" }>;

/** What an agent does that the test plays. Whether that is right is for the worker to say. */
export type AgentStep =
  /** For a new session. A resumed one is loaded and reported before the first step. */
  | { readonly kind: "start_session"; readonly session_id: string; readonly is_saved: boolean }
  | { readonly kind: "emit"; readonly event: ProgressEvent }
  | { readonly kind: "write_file"; readonly path: string; readonly content: string }
  | { readonly kind: "delete_file"; readonly path: string }
  /** Waits for what a resumed agent is told. */
  | { readonly kind: "await_steer" }
  /** Adds to the session, and reports nothing. */
  | { readonly kind: "write_session" }
  /** Writes one more file next to the session, as a harness does that keeps the output of its tools. */
  | { readonly kind: "write_session_file"; readonly path: string; readonly content: string | Uint8Array }
  /** Does nothing until the test says so. */
  | { readonly kind: "wait"; readonly until: Promise<null> }
  /** Commits everything, with the message above the trailer, unless `trailer` is false. A detached commit is on no branch, and an orphan has no parent. */
  | {
      readonly kind: "commit";
      readonly message: string;
      readonly trailer?: boolean;
      readonly is_detached?: boolean;
      readonly is_orphan?: boolean;
    }
  /** Merges a competing commit that the worker has fetched. Null leaves the conflicts behind. */
  | { readonly kind: "merge"; readonly theirs: GitRef; readonly commit: MergeCommit | null };

export interface MergeCommit {
  readonly message: string;
  /** The merged contents of the files with a conflict. */
  readonly resolutions: Readonly<Record<string, string>>;
  /** The commit itself has the conflicts, as jj allows, and nothing is left uncommitted. */
  readonly has_conflicts?: boolean;
}

export type AgentEnd =
  | { readonly kind: "emit"; readonly event: FinalEvent }
  /** Is silent until it is aborted or stopped. */
  | { readonly kind: "hang"; readonly ignores_abort?: boolean; readonly error_on_stop?: string }
  /** Ends without an outcome. */
  | { readonly kind: "crash" }
  /** Says something that is no event. */
  | { readonly kind: "babble" };

export interface AgentRun {
  readonly steps: readonly AgentStep[];
  readonly end: AgentEnd;
}

/** What the first, the second and each further run of an execution does. A publisher counts for the execution whose work it is. */
export interface ExecutionScript {
  readonly role: AgentRunCommand["role"];
  readonly execution: ExecutionId | "any";
  readonly runs: readonly AgentRun[];
}

export const MAIN = branchName("main");
export const MESSAGE = "Add the thing\n\nWhat was done\n---\n# not a comment";

export const session = (id = "session-1", isSaved = true): AgentStep => ({ kind: "start_session", session_id: id, is_saved: isSaved });
export const emit = (event: ProgressEvent): AgentStep => ({ kind: "emit", event });
export const say = (text: string): AgentStep => emit({ type: "message", text });
export const writes = (path: string, content: string): AgentStep => ({ kind: "write_file", path, content });
export const commits = (message = MESSAGE): AgentStep => ({ kind: "commit", message });
export const done = (summary = "The work is done"): AgentEnd => ({
  kind: "emit",
  event: { type: "result", outcome: "completed", summary },
});
export const fails = (error: string): AgentEnd => ({ kind: "emit", event: { type: "result", outcome: "error", error } });
export const asks: Extract<AgentEnd, { readonly kind: "emit" }> = {
  kind: "emit",
  event: {
    type: "question",
    question_id: "question-1",
    questions: [{ text: "Which one?\nThink.", options: ["a", "b"] }, { text: "And when?" }],
  },
};
export const ASKED = "Which one?\n  Think.\n- a\n- b\n\nAnd when?";
export const hang: AgentEnd = { kind: "hang" };
export const crash: AgentEnd = { kind: "crash" };

/** A job agent that changes one file, and whatever publishes it. */
export const WORK: AgentRun = { steps: [session(), writes("work.txt", "work\n")], end: done() };
export const PUBLISH: AgentRun = { steps: [session("publisher-1"), commits()], end: done("Published") };
export const jobRuns = (...runs: readonly AgentRun[]): ExecutionScript => ({ role: "job", execution: "any", runs });
export const publisherRuns = (...runs: readonly AgentRun[]): ExecutionScript => ({ role: "publishing", execution: "any", runs });
export const SCRIPT = [jobRuns(WORK), publisherRuns(PUBLISH)];
