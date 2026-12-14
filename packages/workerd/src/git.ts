import { run, runChecked, safeEnv, type ExecResult, type RunOptions } from "@nirvana/workspace";

/** Never prompt, and never let a repository URL pick a transport outside this list (e.g. `ext::` helpers). */
const env = () => safeEnv({ GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "file:https:ssh" });

export const git = (argv: string[], cwd: string): Promise<ExecResult> => run(["git", ...argv], cwd, env());

export const gitChecked = (argv: string[], cwd: string, opts?: RunOptions): Promise<string> =>
  runChecked(["git", ...argv], cwd, env(), opts);

/** For listings that are parsed to make a decision: a huge cap, and truncation is an error rather than a short list. */
export const LISTING: RunOptions = { maxOutputBytes: 256 * 1024 * 1024, requireCompleteOutput: true };
