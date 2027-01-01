import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, runChecked, safeEnv } from "../src/index.ts";

/** The jj config of the isolated home: a test identity. */
export const JJ_TEST_CONFIG = '[user]\nname = "t"\nemail = "t@t"\n';

/**
 * Isolate the process from the developer's git/jj configuration, including on Windows where tools need not look in HOME.
 * The isolated home holds a jj config with a test identity; git helper commands pass theirs with `-c`.
 * Call from beforeAll, and the returned function from afterAll.
 */
export async function isolateHome(): Promise<{ dir: string; restore: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-ws-test-"));
  const home = join(dir, "home");
  const jjDir = join(home, ".config", "jj");
  const jjConfig = join(jjDir, "config.toml");
  await mkdir(jjDir, { recursive: true });
  await writeFile(jjConfig, JJ_TEST_CONFIG);
  const saved = {
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
    JJ_CONFIG: process.env.JJ_CONFIG,
  };
  process.env.HOME = home;
  delete process.env.XDG_CONFIG_HOME;
  process.env.GIT_CONFIG_GLOBAL = join(home, ".gitconfig");
  process.env.JJ_CONFIG = jjConfig;
  return {
    dir,
    restore: async () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const git = async (cwd: string, ...args: string[]) =>
  (
    await runChecked(
      ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args],
      cwd,
      safeEnv({ GIT_TERMINAL_PROMPT: "0" }),
    )
  ).trim();

export const gitRun = (cwd: string, ...args: string[]) =>
  run(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd, safeEnv({ GIT_TERMINAL_PROMPT: "0" }));

/** jj as the agent runs it: with the isolated home's config. */
export const jj = async (cwd: string, ...args: string[]) =>
  (await runChecked(["jj", "--no-pager", "--color=never", ...args], cwd, safeEnv())).trim();

/** A seed repo with one commit on main, and a bare mirror clone of it. Returns both paths. */
export async function makeRepos(dir: string): Promise<{ seed: string; mirror: string }> {
  const seed = join(dir, "seed");
  const mirror = join(dir, "mirror.git");
  await runChecked(["git", "init", "-q", "-b", "main", seed], dir, safeEnv());
  await writeFile(join(seed, "README.md"), "hi\n");
  await writeFile(join(seed, ".gitignore"), "*.ignored\n");
  await git(seed, "add", ".");
  await git(seed, "commit", "-q", "-m", "init");
  await runChecked(["git", "clone", "-q", "--mirror", seed, mirror], dir, safeEnv());
  return { seed, mirror };
}

/** Narrow a value a test has just arranged to exist; throws (a test bug) instead of using `!`. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}

/** An id that a test makes up. The type is that of the place where it is used. */
export const brand = <T extends string>(value: string): T => value as T;
