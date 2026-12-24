import type { Json } from "../../lib/json.ts";

/**
 * Git ref-format rules, ported to TypeScript (see `git check-ref-format`). Differentially tested against the
 * real command. Only the rules git applies to a full ref name are implemented; `validateBaseRef` adds nirvana's
 * own rules on top (reserved refs, no revision expressions).
 */
export function checkRefFormat(name: string): boolean {
  if (name === "" || name === "@") return false;
  // Control characters (incl. space and DEL) and the characters git reserves for revision syntax and globbing.
  if (/[~^:?*[\\]/u.test(name)) return false;
  for (const ch of name) if (ch <= " " || ch === "\x7f") return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.endsWith("/") || name.endsWith(".")) return false;
  // Every component: non-empty, no leading `.`, no `.lock` suffix.
  return name.split("/").every((c) => c !== "" && !c.startsWith(".") && !c.endsWith(".lock"));
}

export type BaseRef = { ok: true; kind: "sha" | "ref" | "name"; value: string } | { ok: false; reason: string };

const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** Every workspace has a branch of its own in the mirror: this and the job execution id. */
export const WORKSPACE_BRANCHES = "refs/heads/nirvana-execution-";

/** Refs the workspace machinery owns or that never name a branch tip: never a base. */
function reserved(full: string): string | null {
  if (full.startsWith(WORKSPACE_BRANCHES)) return "the branches of workspaces are reserved";
  if (full.startsWith("refs/jj/")) return "refs/jj/* is reserved";
  if (full.startsWith("refs/pull/")) return "refs/pull/* is not mirrored";
  return null;
}

/**
 * Shape check for a task's base ref, run before a task is stored (resolution against the mirror is the
 * worker's job). Accepts a branch or tag short name, a full `refs/heads/*` or `refs/tags/*` ref, or a full-length
 * lowercase commit id. Rejects everything else, in particular revision expressions (`main~1`, `main^`, `@{u}`)
 * that a workspace driver would otherwise evaluate, and the reserved refs.
 */
export function validateBaseRef(input: Json | undefined): BaseRef {
  if (typeof input !== "string" || input === "") return { ok: false, reason: "base ref must be a non-empty string" };
  if (SHA.test(input)) return { ok: true, kind: "sha", value: input };
  if (input.startsWith("-")) return { ok: false, reason: "base ref must not start with '-'" };
  if (input === "FETCH_HEAD" || input === "HEAD" || input === "ORIG_HEAD") {
    return { ok: false, reason: `${input} is not a branch or tag` };
  }
  // A short or upper-case hex string is an ordinary name here; the worker resolves names by exact ref lookup only.
  if (!checkRefFormat(input)) return { ok: false, reason: "not a valid git ref name" };
  if (input.startsWith("refs/")) {
    if (!input.startsWith("refs/heads/") && !input.startsWith("refs/tags/")) {
      return { ok: false, reason: "only refs/heads/* and refs/tags/* can be a base" };
    }
    const r = reserved(input);
    return r ? { ok: false, reason: r } : { ok: true, kind: "ref", value: input };
  }
  const r = reserved(`refs/heads/${input}`);
  return r ? { ok: false, reason: r } : { ok: true, kind: "name", value: input };
}
