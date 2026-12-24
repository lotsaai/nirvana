import { run, runChecked, safeEnv, type ExecResult, type RunOptions } from "@nirvana/workspace";

/** Never prompt, and never let a repository URL pick a transport outside this list (e.g. `ext::` helpers). */
export const gitEnv = (extra: Record<string, string> = {}) =>
  safeEnv({ GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:http:https:ssh", ...extra });

export const git = (argv: string[], cwd: string): Promise<ExecResult> => run(["git", ...argv], cwd, gitEnv());

export const gitChecked = (argv: string[], cwd: string, opts?: RunOptions): Promise<string> =>
  runChecked(["git", ...argv], cwd, gitEnv(), opts);

/** For listings that are parsed to make a decision: a huge cap, and truncation is an error rather than a short list. */
export const LISTING: RunOptions = { maxOutputBytes: 256 * 1024 * 1024, requireCompleteOutput: true };
