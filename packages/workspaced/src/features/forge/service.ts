import { boolean, object, parseJson, string, type Json } from "../../lib/json.ts";
import { commitId, runChecked, safeEnv } from "@nirvana/workspace";
import type { NewPullRequest, PullRequest } from "./types.ts";

// PRs through the command of the forge, `gh` for GitHub and `gt` for Gitea, which the worker's user is signed in to.

const FIELDS = {
  gh: { draft: "isDraft", branch: "headRefName", commit: "headRefOid" },
  gt: { draft: "draft", branch: "head", commit: "head_sha" },
} as const;

type Tool = keyof typeof FIELDS;
const fieldsOf = (tool: Tool) => ["url", "state", "body", ...Object.values(FIELDS[tool])].join(",");

/** `git@host:owner/repo.git` and `ssh://git@host/owner/repo.git` as the address of the repository's page. */
export function pageOf(repo: string): string {
  const scp = /^(?:[^@/]+@)?([^:/]+):(?!\/\/)(.+)$/u.exec(repo);
  const ssh = /^ssh:\/\/(?:[^@/]+@)?([^:/]+)(?::\d+)?\/(.+)$/u.exec(repo);
  const [, host, path] = ssh ?? scp ?? [];
  return (host ? `https://${host}/${path}` : repo).replace(/(\.git)?\/?$/u, "");
}

const toolOf = (address: string): Tool => (/^https?:\/\/(www\.)?github\.com\//u.test(address) ? "gh" : "gt");

const call = (tool: Tool, args: string[]) =>
  runChecked([tool, "pr", ...args], process.cwd(), safeEnv({ GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }), { timeoutMs: 60_000 });

/** What the forge's command printed. */
function parse(tool: Tool, v: Json): PullRequest {
  const what = `the PR that ${tool} printed`;
  const pr = object(v, what);
  const names = FIELDS[tool];
  return {
    url: string(pr, "url", what),
    open: string(pr, "state", what).toLowerCase() === "open",
    draft: boolean(pr, names.draft, what),
    branch: string(pr, names.branch, what),
    commit: commitId(string(pr, names.commit, what)),
    body: string(pr, "body", what),
  };
}

export async function readPullRequest(url: string): Promise<PullRequest> {
  const tool = toolOf(url);
  return parse(tool, parseJson(await call(tool, ["view", url, "--json", fieldsOf(tool)])));
}

/** The open PR of a branch. */
export async function findPullRequest(repo: string, branch: string): Promise<PullRequest | null> {
  const page = pageOf(repo);
  const tool = toolOf(page);
  const found = parseJson(await call(tool, ["list", "-R", page, "--head", branch, "--state", "open", "--json", fieldsOf(tool)]));
  if (!Array.isArray(found)) throw new Error(`${tool} did not print a list of PRs`);
  return found.map((pr) => parse(tool, pr)).find((pr) => pr.branch === branch) ?? null;
}

export async function createPullRequest(repo: string, pr: NewPullRequest): Promise<void> {
  const page = pageOf(repo);
  const args = ["create", "-R", page, "--head", pr.branch, "--base", pr.base, "--title", pr.title, "--body", pr.body];
  await call(toolOf(page), pr.draft ? [...args, "--draft"] : args);
}

export const describePullRequest = async (url: string, body: string): Promise<void> =>
  void (await call(toolOf(url), ["edit", url, "--body", body]));

export const markReady = async (url: string): Promise<void> => void (await call(toolOf(url), ["ready", url]));
