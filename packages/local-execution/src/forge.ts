import { branchName, commitId, type PullRequest, pullRequestUrl, refuse, WireViolation } from "@nirvana/wire";
import type { Forge } from "@nirvana/worker";
import { address, ForgeStatus, parseForgeUrl, type Provider, provider, type PullAddress, pullsPath, request } from "./forge-http.ts";

interface RestPull {
  readonly pr: PullRequest;
  readonly title: string;
  readonly nodeId: string | null;
  readonly contentVersion: number | undefined;
}

function invalid(): never {
  throw refuse(-32603, "Invalid forge pull request response");
}

function json(text: string): object {
  try {
    const value: object | string | number | boolean | null = JSON.parse(text);
    if (value && typeof value === "object") return value;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return invalid();
}

const sameRepo = (a: Omit<PullAddress, "number">, b: Omit<PullAddress, "number">): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();

function checkUrl(raw: string, host: Provider, repo: Omit<PullAddress, "number">, number: string): void {
  try {
    const actual = address(parseForgeUrl(raw, "pull"), host, "pull");
    if (sameRepo(actual, repo) && actual.number === number) return;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
  }
  invalid();
}

const positiveInteger = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

function repoId(part: object, host: Provider): number | null {
  if (host.kind === "gitea") {
    if ("repo_id" in part && typeof part.repo_id === "number") {
      if (positiveInteger(part.repo_id)) return part.repo_id;
      if (part.repo_id === -1) return null;
    }
    return invalid();
  }
  if ("repo" in part) {
    if (part.repo === null) return null;
    if (typeof part.repo === "object" && "id" in part.repo && typeof part.repo.id === "number" && positiveInteger(part.repo.id)) {
      return part.repo.id;
    }
  }
  return invalid();
}

function branchOf(part: object, host: Provider): string {
  // Gitea may return a synthetic refs/pull/<number>/head in ref. Its label holds the source branch.
  const branch = host.kind === "gitea" && "label" in part ? part.label : "ref" in part ? part.ref : undefined;
  return typeof branch === "string" && branch ? branch : invalid();
}

function fromFork(head: object, base: object, host: Provider): boolean {
  const baseId = repoId(base, host);
  return baseId === null ? invalid() : repoId(head, host) !== baseId;
}

function restPull(data: object, host: Provider, repo: Omit<PullAddress, "number">, target?: PullAddress): RestPull {
  if (
    !("html_url" in data) ||
    typeof data.html_url !== "string" ||
    !("number" in data) ||
    typeof data.number !== "number" ||
    !positiveInteger(data.number) ||
    !("state" in data) ||
    (data.state !== "open" && data.state !== "closed") ||
    !("draft" in data) ||
    typeof data.draft !== "boolean" ||
    !("title" in data) ||
    typeof data.title !== "string" ||
    !data.title ||
    !("body" in data) ||
    (typeof data.body !== "string" && !(host.kind === "github" && data.body === null)) ||
    !("head" in data) ||
    !data.head ||
    typeof data.head !== "object" ||
    !("base" in data) ||
    !data.base ||
    typeof data.base !== "object" ||
    !("sha" in data.head) ||
    typeof data.head.sha !== "string"
  )
    return invalid();
  const number = String(data.number);
  if (target && target.number !== number) return invalid();
  checkUrl(data.html_url, host, repo, number);
  const contentVersion = "content_version" in data ? data.content_version : undefined;
  if (contentVersion !== undefined && (typeof contentVersion !== "number" || !Number.isSafeInteger(contentVersion) || contentVersion < 0)) {
    return invalid();
  }
  try {
    return {
      pr: {
        url: pullRequestUrl(data.html_url),
        open: data.state === "open",
        draft: data.draft,
        branch: branchName(branchOf(data.head, host)),
        base: branchName(branchOf(data.base, host)),
        commit: commitId(data.head.sha),
        body: data.body ?? "",
        is_from_fork: fromFork(data.head, data.base, host),
      },
      title: data.title,
      nodeId: "node_id" in data && typeof data.node_id === "string" && data.node_id ? data.node_id : null,
      contentVersion,
    };
  } catch (error) {
    if (error instanceof WireViolation) return invalid();
    throw error;
  }
}

class GraphRejected extends Error {}
function graphPull(
  data: object,
  operation: "convertPullRequestToDraft" | "markPullRequestReadyForReview",
  nodeId: string,
  host: Provider,
  target: PullAddress,
): PullRequest {
  if ("errors" in data) {
    if (!Array.isArray(data.errors)) return invalid();
    if (data.errors.length > 0) throw new GraphRejected("GitHub rejected draft transition");
  }
  if (!("data" in data) || !data.data || typeof data.data !== "object") return invalid();
  const envelope =
    operation === "convertPullRequestToDraft"
      ? "convertPullRequestToDraft" in data.data && data.data.convertPullRequestToDraft
      : "markPullRequestReadyForReview" in data.data && data.data.markPullRequestReadyForReview;
  if (!envelope || typeof envelope !== "object" || !("pullRequest" in envelope)) return invalid();
  const pr = envelope.pullRequest;
  if (
    !pr ||
    typeof pr !== "object" ||
    !("id" in pr) ||
    pr.id !== nodeId ||
    !("number" in pr) ||
    typeof pr.number !== "number" ||
    String(pr.number) !== target.number ||
    !("url" in pr) ||
    typeof pr.url !== "string" ||
    !("state" in pr) ||
    (pr.state !== "OPEN" && pr.state !== "CLOSED" && pr.state !== "MERGED") ||
    !("isDraft" in pr) ||
    typeof pr.isDraft !== "boolean" ||
    !("isCrossRepository" in pr) ||
    typeof pr.isCrossRepository !== "boolean" ||
    !("body" in pr) ||
    typeof pr.body !== "string" ||
    !("headRefName" in pr) ||
    typeof pr.headRefName !== "string" ||
    !pr.headRefName ||
    !("baseRefName" in pr) ||
    typeof pr.baseRefName !== "string" ||
    !pr.baseRefName ||
    !("headRefOid" in pr) ||
    typeof pr.headRefOid !== "string"
  )
    return invalid();
  checkUrl(pr.url, host, target, target.number);
  try {
    return {
      url: pullRequestUrl(pr.url),
      open: pr.state === "OPEN",
      draft: pr.isDraft,
      is_from_fork: pr.isCrossRepository,
      body: pr.body,
      branch: branchName(pr.headRefName),
      base: branchName(pr.baseRefName),
      commit: commitId(pr.headRefOid),
    };
  } catch (error) {
    if (error instanceof WireViolation) return invalid();
    throw error;
  }
}

const normalized = (body: string): string => body.replaceAll("\r\n", "\n").trimEnd();

function matches(pr: PullRequest, intent: { readonly body?: string; readonly draft?: boolean }): boolean {
  return (
    (intent.body === undefined || normalized(pr.body) === normalized(intent.body)) &&
    (intent.draft === undefined || pr.draft === intent.draft)
  );
}

function editable(pr: PullRequest): void {
  if (!pr.open) throw refuse(-32021);
  if (pr.is_from_fork) throw refuse(-32603, "Cannot update a pull request from a fork");
}

function giteaTitle(title: string, draft: boolean, prefixes: readonly string[]): string {
  const prefixOf = (value: string): string | undefined => {
    const lowercase = value.toLowerCase();
    return prefixes.find((prefix) => lowercase.startsWith(prefix.toLowerCase()));
  };
  const current = title.trim();
  if (draft) return prefixOf(current) ? current : `${prefixes[0]} ${current}`;
  let ready = current;
  for (let prefix = prefixOf(ready); prefix !== undefined; prefix = prefixOf(ready)) {
    ready = ready.slice(prefix.length).trimStart();
  }
  return ready || "Pull request";
}

function transportError(error: Error, missing: boolean): never {
  if (!(error instanceof ForgeStatus)) throw error;
  if (missing && error.status === 404) throw refuse(-32006);
  throw refuse(-32603, error.message);
}

/** Direct provider operations. Credentials are captured here, not read during a job. */
export function productionForge(timeout: number): Forge {
  const github = provider("github", process.env.NIRVANA_GITHUB_URL ?? "https://github.com", process.env.NIRVANA_GITHUB_TOKEN);
  const giteaUrl = process.env.NIRVANA_GITEA_URL;
  const giteaToken = process.env.NIRVANA_GITEA_TOKEN;
  if (giteaToken !== undefined && giteaUrl === undefined) throw new Error("NIRVANA_GITEA_TOKEN requires NIRVANA_GITEA_URL");
  const gitea = giteaUrl === undefined ? null : provider("gitea", giteaUrl, giteaToken);
  const prefixes = (process.env.NIRVANA_GITEA_DRAFT_PREFIXES ?? "WIP:,[WIP]").split(",").map((prefix) => prefix.trim());
  if (prefixes.some((prefix) => !prefix)) throw new Error("Invalid NIRVANA_GITEA_DRAFT_PREFIXES");

  if (gitea?.web.origin === github.web.origin) throw new Error("GitHub and Gitea require separate URL origins");
  function locate(value: string, type: "repo" | "pull" = "repo"): { readonly host: Provider; readonly url: URL } {
    const url = parseForgeUrl(value, type);
    if (gitea && url.origin === gitea.web.origin && url.pathname.startsWith(`${gitea.web.pathname.replace(/\/$/u, "")}/`)) {
      return { host: gitea, url };
    }
    if (url.origin === github.web.origin) return { host: github, url };
    throw new Error("No forge configured for this URL origin");
  }

  const get = (host: Provider, path: string, signal: AbortSignal) => request(host, path, { method: "GET", signal, timeout });

  async function read(host: Provider, target: PullAddress, signal: AbortSignal): Promise<RestPull> {
    try {
      const { text } = await get(host, `${pullsPath(target)}/${target.number}`, signal);
      return restPull(json(text), host, target, target);
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof Error)) throw error;
      return transportError(error, true);
    }
  }

  return {
    async find(intent, signal) {
      const { host, url } = locate(intent.repo);
      const repo = address(url, host, "repo");
      const query = new URLSearchParams({ state: "open" });
      if (host.kind === "github") {
        query.set("head", `${repo.owner}:${intent.branch}`);
        query.set("per_page", "50");
        if (intent.base !== undefined) query.set("base", intent.base);
      } else {
        query.set("head", `${repo.owner}/${repo.repo}:${intent.branch}`);
        query.set("limit", "50");
      }
      const pages = new Set<string>();
      let listed = 0;
      for (let page = 1; ; page += 1) {
        query.set("page", String(page));
        try {
          const { text, link, total } = await get(host, `${pullsPath(repo)}?${query}`, signal);
          const entries = json(text);
          if (!Array.isArray(entries)) return invalid();
          if (entries.length === 0) return null;
          const items: readonly (object | string | number | boolean | null)[] = entries;
          const numbers: string[] = [];
          for (const item of items) {
            if (
              !item ||
              typeof item !== "object" ||
              !("number" in item) ||
              typeof item.number !== "number" ||
              !positiveInteger(item.number) ||
              !("state" in item) ||
              (item.state !== "open" && item.state !== "closed")
            ) {
              return invalid();
            }
            numbers.push(String(item.number));
            if (item.state === "closed") continue;
            if (
              !("head" in item) ||
              !item.head ||
              typeof item.head !== "object" ||
              !("base" in item) ||
              !item.base ||
              typeof item.base !== "object"
            )
              return invalid();
            if (fromFork(item.head, item.base, host)) continue;
            // AGit entries have a synthetic head ref instead of a branch on the repository.
            if (host.kind === "gitea" && "label" in item.head && item.head.label === "") continue;
            if (branchOf(item.head, host) === intent.branch && (intent.base === undefined || branchOf(item.base, host) === intent.base))
              return restPull(item, host, repo).pr;
          }
          listed += entries.length;
          const signature = numbers.join(",");
          if (pages.has(signature)) return invalid();
          pages.add(signature);
          const next = link?.includes('rel="next"') === true;
          if (!next && (link !== null || host.kind === "github" || (total !== null && listed >= Number(total)))) return null;
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof Error)) throw error;
          return transportError(error, false);
        }
      }
    },

    async read({ repo, url: targetUrl }, signal) {
      const { host, url } = locate(targetUrl, "pull");
      const target = address(url, host, "pull");
      const repository = locate(repo);
      if (host !== repository.host || !sameRepo(target, address(repository.url, host, "repo"))) {
        throw refuse(-32006, "The pull request is not in the job repository");
      }
      return (await read(host, target, signal)).pr;
    },

    async create(intent, signal) {
      const { host, url } = locate(intent.repo);
      const repo = address(url, host, "repo");
      if (intent.branch.includes(":")) throw new Error("A pull request source must be a branch on its own repository");
      const { branch: head, base, body, draft } = intent;
      const payload =
        host.kind === "github"
          ? { head, base, body, draft, title: intent.title }
          : { head, base, body, title: giteaTitle(intent.title, draft, prefixes) };
      try {
        const { text } = await request(host, pullsPath(repo), { method: "POST", body: payload, signal, timeout });
        const { pr } = restPull(json(text), host, repo);
        if (!pr.open || pr.is_from_fork || pr.branch !== head || pr.base !== base || !matches(pr, intent)) return invalid();
        return { kind: "created", pr };
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        if (error instanceof ForgeStatus && error.duplicate) return { kind: "refused", reason: "already_open" };
        return transportError(error, false);
      }
    },

    async update(intent, signal) {
      const { host, url } = locate(intent.url, "pull");
      const target = address(url, host, "pull");
      const path = `${pullsPath(target)}/${target.number}`;
      const initial = await read(host, target, signal);
      editable(initial.pr);
      const check = (pr: PullRequest, fields: { readonly body?: string; readonly draft?: boolean }): void => {
        editable(pr);
        if (pr.branch !== initial.pr.branch || pr.base !== initial.pr.base || !matches(pr, fields)) invalid();
      };
      const accept = (pr: PullRequest): PullRequest => {
        check(pr, intent);
        return pr;
      };
      if (matches(initial.pr, intent)) return accept(initial.pr);
      let current = initial;
      try {
        const body = intent.body !== undefined && normalized(current.pr.body) !== normalized(intent.body) ? intent.body : undefined;
        if (host.kind === "gitea") {
          const patch = async (fields: { readonly title?: string; readonly body?: string }): Promise<RestPull> => {
            const reply = await request(host, path, {
              method: "PATCH",
              body: { ...fields, content_version: current.contentVersion },
              signal,
              timeout,
            });
            return restPull(json(reply.text), host, target, target);
          };
          if (current.pr.draft && intent.draft === false && body !== undefined) {
            // Gitea can expose the ready title before applying a combined PATCH's body.
            current = await patch({ body });
            check(current.pr, { body, draft: true });
            if (initial.contentVersion !== undefined && current.contentVersion === undefined) return invalid();
            return accept((await patch({ title: giteaTitle(current.title, false, prefixes) })).pr);
          }
          const title =
            intent.draft === undefined || intent.draft === current.pr.draft ? undefined : giteaTitle(current.title, intent.draft, prefixes);
          return accept((await patch({ title, body })).pr);
        }
        if (intent.draft !== undefined && current.pr.draft !== intent.draft && !current.nodeId) return invalid();
        if (body !== undefined) {
          const reply = await request(host, path, { method: "PATCH", body: { body }, signal, timeout });
          current = restPull(json(reply.text), host, target, target);
          editable(current.pr);
          if (
            current.nodeId !== initial.nodeId ||
            current.pr.branch !== initial.pr.branch ||
            current.pr.base !== initial.pr.base ||
            !matches(current.pr, { body })
          )
            return invalid();
        }
        if (intent.draft === undefined || current.pr.draft === intent.draft) return accept(current.pr);
        if (!current.nodeId) return invalid();
        const operation = intent.draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
        const reply = await request(host, "/graphql", {
          method: "POST",
          signal,
          timeout,
          body: {
            query: `mutation($id: ID!) { ${operation}(input: {pullRequestId: $id}) { pullRequest { id number url state isDraft isCrossRepository headRefName baseRefName headRefOid body } } }`,
            variables: { id: current.nodeId },
          },
        });
        return accept(graphPull(json(reply.text), operation, current.nodeId, host, target));
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof Error)) throw error;
        if (error instanceof GraphRejected || (error instanceof ForgeStatus && (error.status === 409 || error.status === 422))) {
          // Another writer can close the PR or finish the same update before a conflict reaches us.
          const actual = await read(host, target, signal);
          editable(actual.pr);
          if (matches(actual.pr, intent)) return accept(actual.pr);
          throw refuse(-32603, error.message);
        }
        return transportError(error, true);
      }
    },
  };
}
