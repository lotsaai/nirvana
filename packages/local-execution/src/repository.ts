import { randomUUID } from "node:crypto";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { branchName, commitId } from "@nirvana/wire";
import type { BranchName, CommitId, GitRef } from "@nirvana/wire";
import type { Content, Repository } from "@nirvana/worker";
import {
  changedFiles,
  exclusively,
  findCommit,
  git,
  isAncestor,
  messageOf,
  type Mirror,
  NEVER,
  obtainCommit,
  tryGit,
  updateMirror,
  upstream,
} from "./lib/git.ts";

/** A branch, a tag or a full commit id. Any other expression is none. */
async function resolveRef(mirror: Mirror, ref: GitRef): Promise<{ readonly commit: CommitId | null; readonly isBranch: boolean }> {
  // Otherwise git would evaluate what follows the name, such as `main~1`.
  const isName = (await tryGit(mirror, ["check-ref-format", `refs/heads/${ref}`])).code === 0;
  const branch = isName ? await findCommit(mirror, upstream(ref)) : null;
  if (branch) return { commit: branch, isBranch: true };
  const tag = isName ? await findCommit(mirror, `refs/tags/${ref}`) : null;
  if (tag) return { commit: tag, isBranch: false };
  if (/^([0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref)) {
    const id = commitId(ref);
    if (await obtainCommit(mirror, id)) return { commit: id, isBranch: false };
  }
  return { commit: null, isBranch: false };
}

async function defaultBranch(mirror: Mirror): Promise<BranchName | null> {
  const head = await git(mirror, ["ls-remote", "--symref", mirror.repo, "HEAD"]);
  const { name } = /^ref: refs\/heads\/(?<name>\S+)\tHEAD$/mu.exec(head)?.groups ?? {};
  return name === undefined ? null : branchName(name);
}

/** Works on bare mirrors on this machine, with git and the credentials of the worker's user. */
export function gitRepository(dataDir: string): Repository {
  /** Takes the commits of a bundle over into the mirror, as they are. No ref names them. */
  async function unbundle(mirror: Mirror, branch: BranchName, work: Content): Promise<CommitId> {
    const folder = join(dataDir, "imports");
    await mkdir(folder, { recursive: true });
    const file = join(folder, randomUUID());
    try {
      {
        await using target = await open(file, "w", 0o600);
        for await (const chunk of work.open()) await target.appendFile(chunk);
      }
      const [id = ""] = (await exclusively(mirror, () => git(mirror, ["bundle", "unbundle", file, `refs/heads/${branch}`]))).split(" ");
      return commitId(id);
    } finally {
      await rm(file, { force: true });
    }
  }

  return {
    async resolve(repo, ref, signal) {
      const mirror = { dataDir, repo, signal };
      await updateMirror(mirror);
      return { ...(await resolveRef(mirror, ref)), defaultBranch: await defaultBranch(mirror) };
    },

    async push({ repo, branch, commit, work }, signal) {
      const mirror = { dataDir, repo, signal };
      if (work && !(await findCommit(mirror, commit)) && (await unbundle(mirror, branch, work.content)) !== commit) {
        throw new Error(`the work does not lead to ${commit}`);
      }
      const pushed = await tryGit(mirror, ["push", "--quiet", repo, `${commit}:refs/heads/${branch}`]);
      if (pushed.code === 0) return "pushed";
      console.warn(`The push of ${branch} failed: ${pushed.stderr}`);
      return "failed";
    },

    async fetch(repo, branch, signal) {
      const mirror = { dataDir, repo, signal };
      await updateMirror(mirror);
      return findCommit(mirror, upstream(branch));
    },
    fetched: (repo, branch) => findCommit({ dataDir, repo, signal: NEVER }, upstream(branch)),
    async obtain(repo, commit, signal) {
      const mirror = { dataDir, repo, signal };
      await updateMirror(mirror);
      return obtainCommit(mirror, commit);
    },
    isAncestor: (repo, ancestor, commit) => isAncestor({ dataDir, repo, signal: NEVER }, ancestor, commit),
    mergeBase: async (repo, one, other) => commitId(await git({ dataDir, repo, signal: NEVER }, ["merge-base", one, other])),
    changedFiles: (repo, kind, from, to) => changedFiles({ dataDir, repo, signal: NEVER }, kind, from, to),
    message: (repo, commit) => messageOf({ dataDir, repo, signal: NEVER }, commit),
    async mentioning(repo, branch, text) {
      const args = ["log", "--topo-order", "--fixed-strings", `--grep=${text}`, "--format=%H", upstream(branch), "--"];
      return (await git({ dataDir, repo, signal: NEVER }, args)).split("\n").filter(Boolean).map(commitId);
    },
    importWork: (repo, branch, work) => unbundle({ dataDir, repo, signal: NEVER }, branch, work),
  };
}
