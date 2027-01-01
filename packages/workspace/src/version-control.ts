import { lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { run, runChecked, safeEnv } from "./exec.ts";
import type { Workspace } from "./types.ts";

/**
 * The version control of a workspace for an agent that has no shell and cannot edit files (docs/design/v0.md, 5.10).
 * Every method returns text for the agent. No method deletes a file, except where a merge has a conflict about it.
 */
export interface VersionControl {
  status(): Promise<string>;
  /** What has changed since a commit: the last one by default. */
  diff(commit?: string, path?: string): Promise<string>;
  log(commit?: string): Promise<string>;
  /** Commit everything in the workspace. Concludes a merge that had conflicts. */
  commit(message: string): Promise<string>;
  /** Merge a commit. Files with a conflict are left with conflict markers. */
  merge(commit: string, message: string): Promise<string>;
  /**
   * Give a file that has a conflict its merged content. Null accepts its deletion by one of the sides. A file that the
   * workspace's own work has deleted stays deleted.
   */
  resolve(path: string, content: string | null): Promise<string>;
}

/** What the drivers do differently. */
type Backend = {
  /** The files that have a conflict. */
  conflicts(): Promise<string[]>;
  /** The commits that the merge with a conflict merges. */
  sides(): Promise<string[]>;
  /** A conflict in this file has been resolved in the workspace. */
  resolved(path: string): Promise<void>;
  commit(message: string): Promise<void>;
  /** Commits the merge if it has no conflict. */
  merge(commit: string, message: string): Promise<void>;
};

const COMMIT = /^[0-9a-f]{7,64}$/u;
/** jj's own files in a workspace. Git ignores the pathspec in a workspace that has none. */
const WORK = ["--", ".", ":(exclude).jj"];

/** How jj is called in a workspace. Paths end with NUL: every other character can be in a name. */
const JJ = ["jj", "--no-pager", "--color=never", "--config=ui.conflict-marker-style=git"];
const nul = (s: string) => s.split("\0").filter(Boolean);

/**
 * Put the work back as it was before anything was committed: the files of the git tree `tree`, on the base of the workspace.
 * Commits on the workspace's branch and a merge that is not concluded are dropped.
 */
export async function restoreWork(ws: Workspace, tree: string): Promise<void> {
  const env = safeEnv({ GIT_TERMINAL_PROMPT: "0" });
  if (ws.driver === "jj") {
    const jj = (...args: string[]) => runChecked([...JJ, ...args], ws.path, env);
    await jj("new", `commit_id(${ws.baseSha})`);
    await jj("bookmark", "set", ws.branch, "-r", "@-", "--allow-backwards");
    await jj("git", "export");
  }
  const git = (...args: string[]) => runChecked(["git", ...args], ws.path, env);
  await git("add", "--all", ...WORK); // what is in the index and not in the tree is then deleted
  // jj snapshots the bytes on disk without reversing Git's automatic line-ending conversion.
  await git(...(ws.driver === "jj" ? ["-c", "core.autocrlf=false"] : []), "read-tree", "--reset", "-u", tree);
  await git("reset", "--quiet", "--mixed", ws.baseSha);
}

/** `env` is added to the environment of every command. */
export function createVersionControl(ws: Workspace, env: Record<string, string> = {}): VersionControl {
  const commandEnv = safeEnv({ ...env, GIT_TERMINAL_PROMPT: "0" });
  const git = (...args: string[]) => runChecked(["git", ...args], ws.path, commandEnv);
  const succeeds = async (...args: string[]) => (await run(["git", ...args], ws.path, commandEnv)).code === 0;
  const has = (commit: string, path: string) => succeeds("cat-file", "-e", `${commit}:${path}`);
  const head = async () => (await git("log", "-1", "--format=%h %s", "HEAD")).trim();

  function known(commit: string): string {
    if (!COMMIT.test(commit)) throw new Error(`not a commit id: ${commit}`);
    return commit;
  }

  const gitBackend: Backend = {
    conflicts: async () => nul(await git("diff", "--name-only", "--diff-filter=U", "-z")),
    sides: async () => ["HEAD", "MERGE_HEAD"],
    resolved: async (path) => void (await git("add", "--all", "--", `:(literal)${path}`)),
    async commit(message) {
      await git("add", "--all", ...WORK);
      await git("commit", "--quiet", "-m", message);
    },
    async merge(commit, message) {
      // A file that the other side has added stays where it is, also when this side has renamed its directory.
      const args = ["-c", "merge.directoryRenames=false", "merge", "--quiet", "-m", message, commit];
      const r = await run(["git", ...args], ws.path, commandEnv);
      if (r.code !== 0 && (await gitBackend.conflicts()).length === 0) throw new Error(r.stderr.trim() || r.stdout.trim());
    },
  };

  const jj = (...args: string[]) => runChecked([...JJ, ...args], ws.path, commandEnv);
  const parents = async () => (await jj("log", "--no-graph", "-r", "@-", "-T", 'commit_id ++ "\\n"')).split("\n").filter(Boolean);

  /** The branch and git's HEAD follow: the daemon and the forge read them. */
  async function moveBranch(): Promise<void> {
    await jj("bookmark", "set", ws.branch, "-r", "@-");
    await jj("git", "export");
  }

  const jjBackend: Backend = {
    conflicts: async () => nul(await jj("file", "list", "-T", 'if(conflict, path ++ "\\0")')),
    sides: parents,
    resolved: async () => {}, // jj reads the workspace
    async commit(message) {
      // By itself jj leaves out new files that are large, and files that git tracks although they are ignored.
      const files = nul(await git("ls-files", "-z", "--cached", "--others", "--exclude-standard", ...WORK));
      const tracked = new Set(nul(await jj("file", "list", "-T", 'path ++ "\\0"')));
      const missing = files.filter((f) => !tracked.has(f) && lstatSync(join(ws.path, f), { throwIfNoEntry: false }));
      // In batches: the arguments of a command have a maximum size.
      for (let i = 0; i < missing.length; i += 500) {
        await jj("file", "track", "--include-ignored", ...missing.slice(i, i + 500).map((f) => `root-file:${JSON.stringify(f)}`));
      }
      const unchanged = (await jj("log", "--no-graph", "-r", "@", "-T", "empty")).trim() === "true";
      if (unchanged && (await parents()).length === 1) throw new Error("nothing to commit");
      await jj("commit", "-m", message);
      await moveBranch();
    },
    async merge(commit, message) {
      await jj("git", "import");
      const [current] = await parents();
      if (!current) throw new Error("the workspace has no commit");
      const isAhead = await succeeds("merge-base", "--is-ancestor", current, commit);
      if (isAhead) await jj("new", `commit_id(${commit})`);
      else {
        await jj("new", `commit_id(${current})`, `commit_id(${commit})`, "-m", message);
        if ((await jjBackend.conflicts()).length > 0) return;
        await jj("new");
      }
      await moveBranch();
    },
  };

  const backend = ws.driver === "jj" ? jjBackend : gitBackend;

  async function conflictText(): Promise<string> {
    const files = await backend.conflicts();
    return files.length === 0 ? "" : `These files have a conflict:\n${files.join("\n")}\n`;
  }

  return {
    status: async () => (await git("status", "--short", "--branch", "--untracked-files=all", ...WORK)) + (await conflictText()),
    diff: async (commit = "HEAD", path) =>
      git("diff", "--no-ext-diff", commit === "HEAD" ? commit : known(commit), ...(path ? ["--", `:(literal)${path}`] : WORK)),
    log: async (commit = "HEAD") => git("log", "--stat", "-n", "30", commit === "HEAD" ? commit : known(commit)),
    async commit(message) {
      const conflicts = await conflictText();
      if (conflicts) throw new Error(conflicts);
      await backend.commit(message);
      return `Committed: ${await head()}`;
    },
    async merge(commit, message) {
      if (await succeeds("merge-base", "--is-ancestor", known(commit), "HEAD")) return "Already merged.";
      const uncommitted = (await git("status", "--porcelain", "--untracked-files=all", ...WORK)) + (await conflictText());
      if (uncommitted) throw new Error(`Commit these changes first:\n${uncommitted}`);
      await backend.merge(commit, message);
      return (await conflictText()) || `Merged: ${await head()}`;
    },
    async resolve(path, content) {
      if (!(await backend.conflicts()).includes(path)) throw new Error(`${path} has no conflict`);
      const file = join(ws.path, path);
      const mode = lstatSync(file, { throwIfNoEntry: false });
      if (content === null) {
        const kept = await Promise.all((await backend.sides()).map((side) => has(side, path)));
        if (kept.every(Boolean)) throw new Error(`neither side has deleted ${path}`);
      } else if ((await has(ws.baseSha, path)) && !(await has(`refs/heads/${ws.branch}`, path))) {
        // The branch does not move before the merge is concluded.
        throw new Error(`the work deletes ${path}: accept its deletion`);
      }
      // Replaced, not written through: it may be a symbolic link.
      rmSync(file, { force: true });
      if (content !== null) {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, content, { mode: mode?.isFile() ? mode.mode : 0o644 });
      }
      await backend.resolved(path);
      return (await conflictText()) || "No conflict is left. Commit to conclude the merge.";
    },
  };
}
