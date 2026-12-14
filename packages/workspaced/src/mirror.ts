import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { validateBaseRef } from "@nirvana/protocol";
import { withRepoLock } from "@nirvana/workspace";
import { git, gitChecked, LISTING } from "./git.ts";

/**
 * The daemon's copy of a source repository. Branches and tags are mirrored; `agent` and `agent/*` are not: they are
 * the daemon's own namespace (a branch named `agent` upstream would make every `agent/<task-id>` uncreatable) and
 * a forced fetch must never touch them. `refs/jj/*` is not matched either, so prune leaves the jj driver's refs alone.
 */
export const MIRROR_REFSPECS = ["+refs/heads/*:refs/heads/*", "^refs/heads/agent", "^refs/heads/agent/*", "+refs/tags/*:refs/tags/*"];

/**
 * A local path becomes absolute (against the daemon's working directory): git resolves a relative remote url against
 * the mirror, not against the daemon, so it would point nowhere. URLs (`scheme://`) and scp-style addresses (a colon
 * before the first slash) are left as they are.
 */
export function normalizeRepo(repo: string): string {
  const colon = repo.indexOf(":");
  const slash = repo.indexOf("/");
  const remote = repo.includes("://") || (colon > 0 && (slash === -1 || colon < slash));
  return remote ? repo : resolve(repo);
}

export const mirrorPath = (root: string, repo: string): string =>
  join(resolve(root), "mirrors", `${createHash("sha256").update(normalizeRepo(repo)).digest("hex").slice(0, 16)}.git`);

function assertRepo(repo: string): void {
  if (repo === "" || repo.startsWith("-") || /[\0\n]/u.test(repo)) throw new Error(`invalid repository: ${JSON.stringify(repo)}`);
}

const initializing = new Map<string, Promise<void>>();

/** Create (or re-configure) the bare mirror of `repo` under `<root>/mirrors`. Idempotent; returns its path. */
export async function ensureMirror(root: string, rawRepo: string): Promise<string> {
  assertRepo(rawRepo);
  const repo = normalizeRepo(rawRepo);
  const path = mirrorPath(root, repo);
  const prev = initializing.get(path) ?? Promise.resolve();
  const mine = prev.then(async () => {
    await mkdir(join(path, ".."), { recursive: true });
    await gitChecked(["init", "--bare", "--quiet", path], resolve(root, "."));
    // Rewriting the refspecs is a window with none (or only the broad one); a fetch in that window would import
    // `agent` refs and prune ours. So it happens under the lock fetches take, and only when something differs.
    const current = await git(["config", "--get-all", "remote.origin.fetch"], path);
    const url = await git(["config", "--get", "remote.origin.url"], path);
    if (current.stdout.trim().split("\n").join("\0") === MIRROR_REFSPECS.join("\0") && url.stdout.trim() === repo) return;
    await withRepoLock(path, async () => {
      await git(["config", "--unset-all", "remote.origin.fetch"], path); // exit 5 when none: fine
      await gitChecked(["config", "remote.origin.url", repo], path);
      for (const spec of MIRROR_REFSPECS) await gitChecked(["config", "--add", "remote.origin.fetch", spec], path);
    });
  });
  const tail = mine.catch(() => {});
  initializing.set(path, tail);
  try {
    await mine;
  } finally {
    if (initializing.get(path) === tail) initializing.delete(path);
  }
  return path;
}

/**
 * Bring the mirror up to date with its upstream, deleting what upstream deleted. Holds the per-repo mutex that
 * `destroy({deleteBranch: true})` also takes, so a fetch never runs between a keeper check and a branch deletion.
 */
export async function fetchMirror(mirror: string): Promise<void> {
  await withRepoLock(mirror, () => gitChecked(["fetch", "--prune", "--no-tags", "origin"], mirror));
}

export interface ResolvedBase {
  /** Full commit id. This is what the driver gets and what `sessions.workspace.baseSha` records. */
  commit: string;
  /** The ref it came from; null for a raw commit id. */
  ref: string | null;
}

/** The commit a full ref names (annotated tags peeled), or null when the ref does not exist. */
async function refCommit(mirror: string, full: string): Promise<string | null> {
  // `show-ref --verify` is an exact lookup: unlike `rev-parse <name>` it never falls back to another spelling.
  const exact = await git(["show-ref", "--verify", "--", full], mirror);
  if (exact.code !== 0) return null;
  const object = exact.stdout.trim().split(" ")[0];
  if (object === undefined) throw new Error("unreachable: split returned no elements");
  const peeled = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${object}^{commit}`], mirror);
  if (peeled.code !== 0) throw new Error(`${full} does not point at a commit`);
  return peeled.stdout.trim();
}

/** A ref the base may come from: not one of the daemon's own (checked again after expansion, on the full name). */
const usable = (full: string) => {
  const v = validateBaseRef(full);
  return v.ok && v.kind === "ref";
};

/**
 * Resolve a task's base ref to a pinned commit id in the mirror. Accepts what `validateBaseRef` accepts: a branch or
 * tag short name (looked up as `refs/heads/<n>` and `refs/tags/<n>`; both existing with different commits is an
 * error), a full `refs/heads/*` or `refs/tags/*` ref, or a full-length lowercase commit id that is reachable from at
 * least one branch or tag that is not an `agent` ref. Never evaluates revision syntax.
 */
export async function resolveBase(mirror: string, baseRef: string): Promise<ResolvedBase> {
  const v = validateBaseRef(baseRef);
  if (!v.ok) throw new Error(`invalid base ref ${JSON.stringify(baseRef)}: ${v.reason}`);

  if (v.kind === "sha") {
    const found = await git(["rev-parse", "--verify", "--quiet", "--end-of-options", `${v.value}^{commit}`], mirror);
    // A tag object's id peels to another commit; only a commit id is a commit id.
    if (found.code !== 0 || found.stdout.trim() !== v.value) throw new Error(`base ${v.value} is not a commit in the mirror`);
    const holders = await gitChecked(
      ["for-each-ref", "--contains", v.value, "--format=%(refname)", "--exclude=refs/heads/agent", "refs/heads", "refs/tags"],
      mirror,
      LISTING, // complete output or an error, never a silently cut list; agent refs are excluded in git (git >= 2.42)
    );
    if (!holders.split("\n").some((r) => r !== "" && usable(r))) {
      throw new Error(`base ${v.value} is not reachable from any branch or tag of the mirror (agent branches do not count)`);
    }
    return { commit: v.value, ref: null };
  }

  const candidates = v.kind === "ref" ? [v.value] : [`refs/heads/${v.value}`, `refs/tags/${v.value}`];
  const found: Array<{ ref: string; commit: string }> = [];
  for (const full of candidates) {
    if (!usable(full)) continue; // reserved after expansion
    const commit = await refCommit(mirror, full);
    if (commit) found.push({ ref: full, commit });
  }
  const [first] = found;
  if (first === undefined) throw new Error(`base ref ${JSON.stringify(baseRef)} not found in the mirror`);
  if (found.length > 1 && new Set(found.map((f) => f.commit)).size > 1) {
    throw new Error(`base ref ${JSON.stringify(baseRef)} is ambiguous (${found.map((f) => f.ref).join(", ")}); use the full ref`);
  }
  return first;
}
