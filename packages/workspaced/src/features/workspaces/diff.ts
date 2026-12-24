import { rmSync } from "node:fs";
import { join } from "node:path";
import { runChecked, type Workspace } from "@nirvana/workspace";
import { gitChecked, gitEnv } from "./git.ts";

// The work in a workspace as one diff against its base: new and removed files, binary changes and file modes.

/** `dir` is for temporary files. The index of the workspace is not touched. */
export async function workspaceDiff(ws: Workspace, dir: string): Promise<Uint8Array> {
  const index = join(dir, "diff-index");
  const file = join(dir, "workspace.diff");
  rmSync(index, { force: true });
  const git = (...args: string[]) => runChecked(["git", ...args], ws.path, gitEnv({ GIT_INDEX_FILE: index }));
  await git("read-tree", ws.baseSha);
  await git("add", "--all", "--", ".", ":(exclude).jj");
  // The plumbing command ignores how the user likes diffs to look. A file keeps bytes that are not UTF-8.
  const format = ["--cached", "--patch", "--binary", "--full-index", "--no-renames", "--no-ext-diff", "--no-textconv"];
  await git("diff-index", ...format, `--output=${file}`, ws.baseSha);
  return Bun.file(file).bytes();
}

/** Restore the work in a new workspace at the same base. */
export async function applyDiff(ws: Workspace, diff: Uint8Array, dir: string): Promise<void> {
  if (diff.byteLength === 0) return;
  const file = join(dir, "workspace.diff");
  await Bun.write(file, diff);
  await gitChecked(["apply", "--binary", "--whitespace=nowarn", file], ws.path);
}
