import { pullRequestParts, refuse } from "@nirvana/wire";

export interface Provider {
  readonly kind: "github" | "gitea";
  readonly web: URL;
  readonly api: string;
  readonly token: string | undefined;
}

export interface PullAddress {
  readonly owner: string;
  readonly repo: string;
  readonly number: string;
}

const NAME = /^[\w.-]+$/u;

export function parseForgeUrl(value: string, type: "repo" | "pull" = "repo"): URL {
  const url = URL.parse(value);
  if (
    !url ||
    url.username ||
    url.password ||
    (type === "repo" && (url.search || url.hash)) ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "[::1]")))
  ) {
    const suffix = type === "repo" ? ", a query, or a fragment" : "";
    throw new Error(`Forge URL must use HTTPS (or loopback HTTP) without credentials${suffix}`);
  }
  return url;
}

export function provider(kind: Provider["kind"], value: string, token: string | undefined): Provider {
  const url = parseForgeUrl(value);
  url.pathname = url.pathname.replace(/\/+$/u, "");
  if (kind === "github" && url.pathname !== "/") throw new Error("NIRVANA_GITHUB_URL must be an origin");
  if (token !== undefined && !/^[a-zA-Z0-9_.~-]+$/u.test(token)) throw new Error("Invalid forge token");
  const web = url.href.replace(/\/$/u, "");
  if (kind === "gitea") return { kind, web: url, api: `${web}/api/v1`, token };
  const api = web === "https://github.com" ? "https://api.github.com" : `${web}/api/v3`;
  return { kind, web: url, api, token };
}

export function address(url: URL, provider: Provider, type: "repo"): Omit<PullAddress, "number">;
export function address(url: URL, provider: Provider, type: "pull"): PullAddress;
export function address(url: URL, provider: Provider, type: "repo" | "pull"): PullAddress | Omit<PullAddress, "number"> {
  const prefix = provider.web.pathname.replace(/\/$/u, "");
  if (url.origin !== provider.web.origin || !url.pathname.startsWith(`${prefix}/`)) {
    throw new Error("Forge URL is not on its configured installation");
  }
  if (type === "pull") {
    const target = pullRequestParts(url.pathname);
    if (target?.prefix === prefix && target.route === (provider.kind === "github" ? "pull" : "pulls")) return target;
    throw new Error("Invalid forge pull request address");
  }
  const parts = url.pathname
    .slice(prefix.length + 1)
    .replace(/\/$/u, "")
    .split("/");
  const [owner, name] = parts;
  const repo = name?.replace(/\.git$/u, "");
  if (parts.length !== 2 || !owner || !repo || !NAME.test(owner) || !NAME.test(repo) || repo === "." || repo === "..") {
    throw new Error("Invalid forge repository address");
  }
  return { owner, repo };
}

export const pullsPath = ({ owner, repo }: Omit<PullAddress, "number">): string => `/repos/${owner}/${repo}/pulls`;

export class ForgeStatus extends Error {
  readonly status: number;
  readonly duplicate: boolean;

  constructor(provider: Provider["kind"], status: number, errors: string) {
    super(`${provider} returned HTTP ${status}`);
    this.status = status;
    this.duplicate = (provider === "gitea" && status === 409) || (provider === "github" && status === 422 && githubDuplicate(errors));
  }
}

function githubDuplicate(text: string): boolean {
  try {
    const data: object | string | number | boolean | null = JSON.parse(text);
    if (!data || typeof data !== "object" || !("errors" in data) || !Array.isArray(data.errors)) return false;
    const errors: readonly (object | string | number | boolean | null)[] = data.errors;
    return errors.some(
      (entry) =>
        entry !== null &&
        typeof entry === "object" &&
        "message" in entry &&
        typeof entry.message === "string" &&
        /^A pull request already exists for /iu.test(entry.message),
    );
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

export async function request(
  provider: Provider,
  path: string,
  {
    method,
    body,
    signal,
    timeout,
  }: {
    readonly method: "GET" | "POST" | "PATCH";
    readonly body?: object;
    readonly signal: AbortSignal;
    readonly timeout: number;
  },
): Promise<{ readonly text: string; readonly link: string | null; readonly total: string | null }> {
  signal.throwIfAborted();
  if (provider.token === undefined) throw new Error(`No ${provider.kind} token configured`);
  const deadline = AbortSignal.timeout(timeout);
  const either = AbortSignal.any([signal, deadline]);
  const headers = new Headers({
    Accept: provider.kind === "github" ? "application/vnd.github+json" : "application/json",
    Authorization: `${provider.kind === "github" ? "Bearer" : "token"} ${provider.token}`,
  });
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const url =
    path === "/graphql" && provider.api !== "https://api.github.com" ? `${provider.web.origin}/api/graphql` : `${provider.api}${path}`;
  try {
    const response = await fetch(url, { method, headers, body: JSON.stringify(body), signal: either, redirect: "manual" });
    const text = await response.text();
    signal.throwIfAborted();
    if (!response.ok) throw new ForgeStatus(provider.kind, response.status, text);
    return { text, link: response.headers.get("link"), total: response.headers.get("x-total-count") };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ForgeStatus) throw error;
    throw refuse(-32603, deadline.aborted ? `${provider.kind} request timed out` : `${provider.kind} request failed`);
  }
}
