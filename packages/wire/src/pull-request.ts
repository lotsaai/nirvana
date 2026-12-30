import type { PullRequestUrl } from "./types.ts";

export function pullRequestParts(pathname: string): {
  readonly prefix: string;
  readonly owner: string;
  readonly repo: string;
  readonly route: string;
  readonly number: string;
} | null {
  const match = /^(.*)\/([\w.-]+)\/([\w.-]+)\/(pulls?)\/([1-9][0-9]*)\/*$/u.exec(pathname);
  if (!match) return null;
  const [, prefix, owner, repo, route, number] = match;
  return prefix !== undefined && owner && repo && route && number ? { prefix, owner, repo, route, number } : null;
}

/** Compare addresses without changing the URL submitted to the job or reported by a forge. */
export function pullRequestIdentity(value: PullRequestUrl): string {
  const url = URL.parse(value);
  if (!url || url.origin === "null") return value;
  const { origin, pathname } = url;
  const pr = pullRequestParts(pathname);
  return pr === null
    ? `${origin}${pathname.replace(/\/+$/u, "")}`
    : `${origin}${pr.prefix}/${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}/${pr.route}/${pr.number}`;
}
