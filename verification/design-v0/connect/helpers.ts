import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runChecked, safeEnv } from "../../../packages/workspace/src/index.ts";

const ID = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
export const git = async (cwd: string, ...args: string[]) =>
  (await runChecked(["git", ...ID, ...args], cwd, safeEnv({ GIT_TERMINAL_PROMPT: "0" }))).trim();
export interface Upstream {
  /** A local bare repository: the "forge" the daemon mirrors. Nothing in the tests talks to a network. */
  bare: string;
  /** A working clone used to make upstream changes. */
  seed: string;
  c1: string;
  c2: string;
  /** The annotated tag object `v2` (differs from c2). */
  tagObject: string;
}

/**
 * Upstream with: main (c1 <- c2), tags `v2` (annotated, c2) and `light` (lightweight, c1), a branch literally named
 * `agent` (or `agent/old`) and a branch `feature/x`. The .gitignore ignores build output and `.env`.
 */
export async function makeUpstream(dir: string, name = "up", agentBranch: "agent" | "agent/old" = "agent"): Promise<Upstream> {
  const seed = join(dir, `${name}-seed`);
  const bare = join(dir, `${name}.git`);
  await runChecked(["git", "init", "-q", "-b", "main", seed], dir, safeEnv());
  await writeFile(join(seed, ".gitignore"), "node_modules/\ndist/\n.cache/\n.env\n");
  await writeFile(join(seed, "a.txt"), "1\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-q", "-m", "one");
  const c1 = await git(seed, "rev-parse", "HEAD");
  await git(seed, "tag", "light");
  await writeFile(join(seed, "a.txt"), "2\n");
  await git(seed, "commit", "-qam", "two");
  const c2 = await git(seed, "rev-parse", "HEAD");
  await git(seed, "tag", "-a", "v2", "-m", "annotated");
  const tagObject = await git(seed, "rev-parse", "refs/tags/v2");
  await git(seed, "branch", agentBranch); // `agent` and `agent/*` cannot coexist in one repository
  await git(seed, "branch", "feature/x");
  await runChecked(["git", "init", "-q", "--bare", bare], dir, safeEnv());
  await git(seed, "push", "-q", bare, "--all");
  await git(seed, "push", "-q", bare, "--tags");
  return { bare, seed, c1, c2, tagObject };
}

/** Poll `fn` until it returns a truthy value (observed state, never a fixed sleep). */
export async function until<T>(fn: () => T | Promise<T>, what: string, ms = 10_000): Promise<NonNullable<T>> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

/** Narrow a value a test has just arranged to exist; throws (a test bug) instead of using `!`. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}

/** An id that a test makes up. The type is that of the place where it is used. */
export const brand = <T extends string>(value: string): T => value as T;
