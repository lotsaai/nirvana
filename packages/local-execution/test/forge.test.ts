import { afterEach, expect, test } from "bun:test";
import { branchName, commitId, pullRequestUrl, repositoryUrl } from "@nirvana/wire";
import { productionForge } from "../src/forge.ts";

const SIGNAL = new AbortController().signal;
const BRANCH = branchName("work/topic");
const BASE = branchName("main");
const SHA = "c".repeat(40);
const NEXT_SHA = "d".repeat(40);
const REQUEST = { branch: BRANCH, base: BASE, title: "Repair", body: "Fixed\nChecked", draft: true };
const NOT_FOUND = { refusal: { data: { reason: "not_found" } } };
const CLOSED = { refusal: { data: { reason: "closed" } } };
const FAILED = { refusal: { data: { reason: "transient_error" } } };
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const stop of cleanups.splice(0)) stop();
});

function server(fetch: (request: Request, origin: string) => Promise<Response> | Response): string {
  const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request, current) => fetch(request, current.url.origin) });
  cleanups.push(() => {
    void http.stop(true);
  });
  return http.url.origin;
}

async function jsonObject(request: Request): Promise<object> {
  const payload = await request.json();
  if (!payload || typeof payload !== "object") throw new Error("Expected JSON object");
  return payload;
}

function configured(github?: string, gitea?: string, timeout = 1000, draftPrefixes?: string) {
  const settings = {
    NIRVANA_GITHUB_URL: github,
    NIRVANA_GITHUB_TOKEN: github === undefined ? undefined : "github-fixture",
    NIRVANA_GITEA_URL: gitea,
    NIRVANA_GITEA_TOKEN: gitea === undefined ? undefined : "gitea-fixture",
    NIRVANA_GITEA_DRAFT_PREFIXES: draftPrefixes,
  };
  const restore = Object.keys(settings).map((key) => [key, process.env[key]] as const);
  try {
    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return productionForge(timeout);
  } finally {
    for (const [key, value] of restore) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function githubPull(origin: string, number = 1) {
  return {
    html_url: `${origin}/lotsa/repo/pull/${number}`,
    number,
    node_id: `PR_${number}`,
    title: "Repair",
    state: "open",
    draft: false,
    body: "Before",
    head: { ref: BRANCH, sha: SHA, repo: { id: 12 } },
    base: { ref: BASE, repo: { id: 12 } },
  };
}

function giteaPull(origin: string, number = 1) {
  return {
    html_url: `${origin}/forge/lotsa/repo/pulls/${number}`,
    number,
    title: "Repair",
    state: "open",
    draft: false,
    body: "Before",
    content_version: 4,
    head: { label: BRANCH, ref: `refs/pull/${number}/head`, sha: SHA, repo_id: 12 },
    base: { label: BASE, ref: BASE, repo_id: 12 },
  };
}

test("GitHub uses REST creation receipts and only treats duplicate validation errors as collisions", async () => {
  let posts = 0;
  const host = server(async (request, origin) => {
    expect(request.headers.get("authorization")).toBe("Bearer github-fixture");
    expect(new URL(request.url).pathname).toBe("/api/v3/repos/lotsa/repo/pulls");
    expect(request.method).toBe("POST");
    expect(await request.json()).toEqual({ head: BRANCH, base: BASE, title: "Repair", body: REQUEST.body, draft: true });
    posts += 1;
    if (posts === 2) return Response.json({ errors: [{ message: `A pull request already exists for lotsa:${BRANCH}.` }] }, { status: 422 });
    if (posts === 3) return Response.json({ errors: [{ message: "No commits between branches" }] }, { status: 422 });
    if (posts === 4) {
      return Response.json({ errors: [false, null, { message: { text: "A pull request already exists for branch" } }] }, { status: 422 });
    }
    return Response.json({ ...githubPull(origin), draft: true, body: "Fixed\r\nChecked  \n" }, { status: 201 });
  });
  const forge = configured(host);
  const intent = { ...REQUEST, repo: repositoryUrl(`${host}/lotsa/repo.git`) };
  expect(await forge.create(intent, SIGNAL)).toEqual({
    kind: "created",
    pr: {
      url: pullRequestUrl(`${host}/lotsa/repo/pull/1`),
      open: true,
      draft: true,
      branch: BRANCH,
      base: BASE,
      commit: commitId(SHA),
      body: "Fixed\r\nChecked  \n",
      is_from_fork: false,
    },
  });
  expect(await forge.create(intent, SIGNAL)).toEqual({ kind: "refused", reason: "already_open" });
  await expect(forge.create(intent, SIGNAL)).rejects.toMatchObject(FAILED);
  await expect(forge.create(intent, SIGNAL)).rejects.toMatchObject(FAILED);
  expect(posts).toBe(4);
});

test("GitHub reconciles partial updates and returns actual GraphQL heads in either draft direction", async () => {
  let body = "Before";
  let draft = false;
  let reject = true;
  const writes: string[] = [];
  const host = server(async (request, origin) => {
    expect(request.headers.get("authorization")).toBe("Bearer github-fixture");
    const path = new URL(request.url).pathname;
    if (path === "/api/graphql") {
      expect(request.method).toBe("POST");
      const payload = await jsonObject(request);
      if (!("query" in payload) || typeof payload.query !== "string" || !("variables" in payload))
        throw new Error("Expected GraphQL mutation");
      expect(payload.variables).toEqual({ id: "PR_1" });
      const operation = payload.query.includes("convertPullRequestToDraft") ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
      expect(payload.query).toContain(operation);
      writes.push(operation);
      if (reject) return Response.json({ errors: [{ message: "permission denied" }], data: { [operation]: null } });
      draft = operation === "convertPullRequestToDraft";
      return Response.json({
        data: {
          [operation]: {
            pullRequest: {
              id: "PR_1",
              number: 1,
              url: `${origin}/lotsa/repo/pull/1`,
              state: "OPEN",
              body,
              isDraft: draft,
              isCrossRepository: false,
              headRefName: BRANCH,
              baseRefName: BASE,
              headRefOid: NEXT_SHA,
            },
          },
        },
      });
    }
    expect(path).toBe("/api/v3/repos/lotsa/repo/pulls/1");
    if (request.method === "PATCH") {
      const payload = await jsonObject(request);
      expect(payload).toEqual({ body: "Fixed" });
      if (!("body" in payload) || typeof payload.body !== "string") throw new Error("Expected a description");
      body = payload.body;
      writes.push("body");
    }
    return Response.json({ ...githubPull(origin), body, draft });
  });
  const forge = configured(host);
  const url = pullRequestUrl(`${host}/lotsa/repo/pull/1`);
  const intent = { url, body: "Fixed", draft: true };
  await expect(forge.update(intent, SIGNAL)).rejects.toMatchObject(FAILED);
  reject = false;
  expect(await forge.update(intent, SIGNAL)).toMatchObject({ url, body: "Fixed", draft: true, commit: NEXT_SHA });
  expect(await forge.update(intent, SIGNAL)).toMatchObject({ url, body: "Fixed", draft: true });
  expect(await forge.update({ url, draft: false }, SIGNAL)).toMatchObject({ url, body: "Fixed", draft: false, commit: NEXT_SHA });
  expect(writes).toEqual(["body", "convertPullRequestToDraft", "convertPullRequestToDraft", "markPullRequestReadyForReview"]);
});

test("GitHub reports a PR closed during a GraphQL draft transition", async () => {
  let closed = false;
  const host = server((request, origin) => {
    if (request.method === "POST") {
      closed = true;
      return Response.json({ errors: [{ message: "Pull request is closed" }] });
    }
    expect(request.method).toBe("GET");
    return Response.json({ ...githubPull(origin), state: closed ? "closed" : "open" });
  });
  const url = pullRequestUrl(`${host}/lotsa/repo/pull/1`);
  await expect(configured(host).update({ url, draft: true }, SIGNAL)).rejects.toMatchObject(CLOSED);
});

test("GitHub does not change the description when a required draft transition has no node ID", async () => {
  const writes: string[] = [];
  const host = server((request, origin) => {
    if (request.method !== "GET") writes.push(request.method);
    return Response.json({ ...githubPull(origin), node_id: null });
  });
  const forge = configured(host);
  const url = pullRequestUrl(`${host}/lotsa/repo/pull/1`);
  await expect(forge.update({ url, body: "Ready with new description", draft: true }, SIGNAL)).rejects.toMatchObject(FAILED);
  expect(writes).toEqual([]);
});

test("Gitea changes the body before exposing a ready title and keeps other edits in one PATCH", async () => {
  const changes: object[] = [];
  let exists = false;
  let title = "";
  let body = "";
  let contentVersion = 4;
  const host = server(async (request, origin) => {
    expect(request.headers.get("authorization")).toBe("token gitea-fixture");
    const path = new URL(request.url).pathname;
    if (request.method === "POST") {
      expect(path).toBe("/forge/api/v1/repos/lotsa/repo/pulls");
      const payload = await jsonObject(request);
      expect(payload).toEqual({ head: BRANCH, base: BASE, title: "Hold: Repair", body: REQUEST.body });
      if (!("title" in payload) || typeof payload.title !== "string" || !("body" in payload) || typeof payload.body !== "string") {
        throw new Error("Expected a title and description");
      }
      if (exists) return Response.json({ message: "pull request already exists" }, { status: 409 });
      exists = true;
      title = payload.title;
      body = payload.body;
    } else {
      expect(path).toBe("/forge/api/v1/repos/lotsa/repo/pulls/1");
      if (request.method === "PATCH") {
        const payload = await jsonObject(request);
        if (!("content_version" in payload) || payload.content_version !== contentVersion) return new Response(null, { status: 409 });
        if ("body" in payload && payload.body === "Rejected") return new Response(null, { status: 500 });
        if ("title" in payload && typeof payload.title === "string") title = payload.title;
        if ("body" in payload && typeof payload.body === "string") body = payload.body;
        changes.push(payload);
        contentVersion += 1;
      }
    }
    return Response.json({ ...giteaPull(origin), title, body, draft: title.startsWith("Hold:"), content_version: contentVersion });
  });
  const forge = configured(undefined, `${host}/forge/`, 1000, "Hold:,WIP:");
  const intent = { ...REQUEST, repo: repositoryUrl(`${host}/forge/lotsa/repo.git`) };
  const url = pullRequestUrl(`${host}/forge/lotsa/repo/pulls/1`);
  expect(await forge.create(intent, SIGNAL)).toMatchObject({ kind: "created", pr: { url, branch: BRANCH, draft: true } });
  expect(await forge.create(intent, SIGNAL)).toEqual({ kind: "refused", reason: "already_open" });
  await expect(forge.update({ url, body: "Rejected", draft: false }, SIGNAL)).rejects.toMatchObject(FAILED);
  expect(await forge.read({ repo: intent.repo, url }, SIGNAL)).toMatchObject({ draft: true, body: REQUEST.body });
  expect(await forge.update({ url, body: "All done", draft: false }, SIGNAL)).toMatchObject({ base: BASE, draft: false, body: "All done" });
  expect(await forge.update({ url, body: "Need input", draft: true }, SIGNAL)).toMatchObject({
    base: BASE,
    draft: true,
    body: "Need input",
  });
  expect(await forge.update({ url, body: "More detail" }, SIGNAL)).toMatchObject({ draft: true, body: "More detail" });
  expect(await forge.update({ url, body: "More detail\n", draft: false }, SIGNAL)).toMatchObject({ draft: false, body: "More detail" });
  expect(changes).toEqual([
    { body: "All done", content_version: 4 },
    { title: "Repair", content_version: 5 },
    { title: "Hold: Repair", body: "Need input", content_version: 6 },
    { body: "More detail", content_version: 7 },
    { title: "Repair", content_version: 8 },
  ]);
});

test("Gitea makes prefix-only draft titles ready with a nonempty title", async () => {
  let title = "WIP:";
  const host = server(async (request, origin) => {
    if (request.method === "PATCH") {
      const payload = await jsonObject(request);
      if (!("title" in payload) || typeof payload.title !== "string" || !payload.title.trim()) return new Response(null, { status: 422 });
      title = payload.title;
    }
    return Response.json({ ...giteaPull(origin), title, draft: title.startsWith("WIP:") });
  });
  const url = pullRequestUrl(`${host}/forge/lotsa/repo/pulls/1`);
  expect(await configured(undefined, `${host}/forge`).update({ url, draft: false }, SIGNAL)).toMatchObject({ draft: false });
  expect(title).toBe("Pull request");
});

test("Gitea recovery ignores fork, hidden fork, closed PR and AGit before returning the matching PR on a later page", async () => {
  const host = server((request, origin) => {
    const url = new URL(request.url);
    expect(url.pathname).toBe("/forge/api/v1/repos/lotsa/repo/pulls");
    expect(url.searchParams.get("state")).toBe("open");
    const pr = giteaPull(origin);
    if (url.searchParams.get("page") === "1") {
      return Response.json(
        [
          { ...pr, head: { ...pr.head, repo_id: 99 } },
          { ...giteaPull(origin, 2), head: { ...pr.head, repo_id: -1, sha: "" } },
          { ...giteaPull(origin, 3), state: "closed" },
          { ...giteaPull(origin, 4), head: { ...pr.head, label: "" } },
        ],
        { headers: { Link: '<https://example.invalid/nope>; rel="next"' } },
      );
    }
    expect(url.searchParams.get("page")).toBe("2");
    return Response.json([giteaPull(origin, 5)]);
  });
  const forge = configured(undefined, `${host}/forge`);
  expect(await forge.find({ repo: repositoryUrl(`${host}/forge/lotsa/repo`), branch: BRANCH }, SIGNAL)).toMatchObject({
    url: `${host}/forge/lotsa/repo/pulls/5`,
    branch: BRANCH,
    is_from_fork: false,
  });
});

test("GitHub pagination filters on source branch but still excludes repositories removed from fork PRs", async () => {
  const host = server((request, origin) => {
    const url = new URL(request.url);
    expect(url.searchParams.get("head")).toBe(`lotsa:${BRANCH}`);
    const first = githubPull(origin);
    if (url.searchParams.get("page") === "1") {
      return Response.json([{ ...first, head: { ...first.head, repo: null } }], {
        headers: { Link: `<${origin}/api/v3/repos/lotsa/repo/pulls?page=2>; rel="next"` },
      });
    }
    expect(url.searchParams.get("page")).toBe("2");
    return Response.json([]);
  });
  expect(await configured(host).find({ repo: repositoryUrl(`${host}/lotsa/repo`), branch: BRANCH }, SIGNAL)).toBeNull();
});

test.each(["github", "gitea"] as const)("%s recovery matches the destination of two PRs with the same head", async (kind) => {
  const release = branchName("release");
  const pull = kind === "github" ? githubPull : giteaPull;
  const host = server((_request, origin) => {
    const first = pull(origin);
    const second = pull(origin, 2);
    return Response.json([first, { ...second, base: { ...second.base, label: release, ref: release } }], {
      headers: { "X-Total-Count": "2" },
    });
  });
  const forge = kind === "github" ? configured(host) : configured(undefined, `${host}/forge`);
  const repo = repositoryUrl(`${host}${kind === "github" ? "" : "/forge"}/lotsa/repo.git`);
  expect(await forge.find({ repo, branch: BRANCH, base: release }, SIGNAL)).toMatchObject({ url: pull(host, 2).html_url, base: release });
  expect(await forge.find({ repo, branch: BRANCH, base: branchName("missing") }, SIGNAL)).toBeNull();
});

test("a malformed forge listing fails instead of establishing a collision match", async () => {
  const host = server((_request, origin) => Response.json([true, githubPull(origin)]));
  const repo = repositoryUrl(`${host}/lotsa/repo.git`);
  await expect(configured(host).find({ repo, branch: BRANCH, base: BASE }, SIGNAL)).rejects.toMatchObject(FAILED);
});

test("provider failures and corrupted create/update receipts do not establish success", async () => {
  let reads = 0;
  let writes = 0;
  const host = server((request, origin) => {
    const path = new URL(request.url).pathname;
    if (path.endsWith("/2")) return new Response(null, { status: 404 });
    if (path.endsWith("/3")) return new Response(null, { status: 429 });
    if (request.method === "GET") {
      reads += 1;
      return Response.json(giteaPull(origin));
    }
    writes += 1;
    if (request.method === "PATCH") {
      return Response.json({ ...giteaPull(origin), body: "Needs input", draft: true, state: "closed" });
    }
    const pr = { ...giteaPull(origin), body: REQUEST.body, draft: true };
    return Response.json(
      writes === 2 ? { ...pr, head: { ...pr.head, sha: "bad-sha" } } : { ...pr, html_url: `${origin}/forge/other/repo/pulls/1` },
    );
  });
  const forge = configured(undefined, `${host}/forge`);
  const pr = (number: number) => pullRequestUrl(`${host}/forge/lotsa/repo/pulls/${number}`);
  const repo = repositoryUrl(`${host}/forge/lotsa/repo`);
  await expect(forge.read({ repo, url: pr(2) }, SIGNAL)).rejects.toMatchObject(NOT_FOUND);
  await expect(forge.update({ url: pr(2), draft: true }, SIGNAL)).rejects.toMatchObject(NOT_FOUND);
  await expect(forge.read({ repo, url: pr(3) }, SIGNAL)).rejects.toMatchObject(FAILED);
  await expect(forge.update({ url: pr(1), body: "Needs input", draft: true }, SIGNAL)).rejects.toMatchObject(CLOSED);
  const intent = { ...REQUEST, repo };
  await expect(forge.create(intent, SIGNAL)).rejects.toMatchObject(FAILED);
  await expect(forge.create(intent, SIGNAL)).rejects.toMatchObject(FAILED);
  expect([reads, writes]).toEqual([1, 3]);
});

test("configured credentials do not follow redirects, other ports, or installation paths", async () => {
  const forwarded: (string | null)[] = [];
  const sink = server((req) => {
    forwarded.push(req.headers.get("authorization"));
    return new Response(null, { status: 500 });
  });
  const requests: (string | null)[] = [];
  const host = server((req) => {
    requests.push(req.headers.get("authorization"));
    return Response.redirect(`${sink}/lotsa/repo/pulls/1`, 307);
  });
  const forge = configured(undefined, `${host}/forge`);
  const repo = repositoryUrl(`${host}/forge/lotsa/repo.git`);
  await expect(forge.read({ repo, url: pullRequestUrl(`${sink}/forge/lotsa/repo/pulls/1`) }, SIGNAL)).rejects.toThrow(
    "No forge configured",
  );
  await expect(forge.read({ repo, url: pullRequestUrl(`${host}/other/lotsa/repo/pulls/1`) }, SIGNAL)).rejects.toThrow(
    "No forge configured",
  );
  await expect(forge.read({ repo, url: pullRequestUrl(`${host}/forge/lotsa/repo/pulls/1`) }, SIGNAL)).rejects.toMatchObject(FAILED);
  expect(requests).toEqual(["token gitea-fixture"]);
  expect(forwarded).toEqual([]);
});

test("target reads require the same forge installation, owner and repository before making a request", async () => {
  const requests: string[] = [];
  const github = server((request, origin) => {
    requests.push(new URL(request.url).pathname);
    return Response.json(githubPull(origin));
  });
  const gitea = server((request, origin) => {
    requests.push(new URL(request.url).pathname);
    return Response.json(giteaPull(origin));
  });
  const forge = configured(github, `${gitea}/forge`);
  const url = pullRequestUrl(`${github}/lotsa/repo/pull/1`);
  for (const other of [`${github}/other/repo.git`, `${github}/lotsa/other.git`, `${gitea}/forge/lotsa/repo.git`]) {
    await expect(forge.read({ url, repo: repositoryUrl(other) }, SIGNAL)).rejects.toMatchObject(NOT_FOUND);
  }
  const repo = repositoryUrl(`${github}/Lotsa/Repo.git`);
  expect(await forge.read({ url, repo }, SIGNAL)).toMatchObject({ url, branch: BRANCH });
  expect(requests).toEqual(["/api/v3/repos/lotsa/repo/pulls/1"]);
});

test("decorated PR links resolve to the provider's canonical receipt without forwarding query or fragment", async () => {
  const requests: string[] = [];
  const host = server(async (request, origin) => {
    const { pathname, search } = new URL(request.url);
    requests.push(`${request.method} ${pathname}${search}`);
    const pr = { ...giteaPull(origin, 7), html_url: `${origin}/Install/lotsa/repo/pulls/7` };
    if (request.method === "GET") return Response.json(pr);
    return Response.json({ ...pr, ...(await jsonObject(request)) });
  });
  const forge = configured(undefined, `${host}/Install`);
  const repo = repositoryUrl(`${host}/Install/lotsa/repo.git`);
  const url = pullRequestUrl(`${host}/Install/Lotsa/Repo/pulls/7//?tab=files#review`);
  const canonical = pullRequestUrl(`${host}/Install/lotsa/repo/pulls/7`);
  await expect(forge.read({ repo, url: pullRequestUrl(`${host}/Install/Lotsa/Repo/pull/7`) }, SIGNAL)).rejects.toThrow(
    "Invalid forge pull request address",
  );
  await expect(forge.read({ repo, url: pullRequestUrl(`${host}/install/Lotsa/Repo/pulls/7#review`) }, SIGNAL)).rejects.toThrow(
    "No forge configured",
  );
  for (const suffix of ["?tab=files", "#review"]) {
    expect(() => configured(undefined, `${host}/Install${suffix}`)).toThrow("without credentials, a query, or a fragment");
    await expect(forge.read({ repo: repositoryUrl(`${repo}${suffix}`), url }, SIGNAL)).rejects.toThrow(
      "without credentials, a query, or a fragment",
    );
  }
  expect(await forge.read({ repo, url }, SIGNAL)).toMatchObject({ url: canonical, branch: BRANCH, body: "Before" });
  expect(await forge.update({ url, body: "After" }, SIGNAL)).toMatchObject({ url: canonical, body: "After" });
  expect(requests).toEqual([
    "GET /Install/api/v1/repos/Lotsa/Repo/pulls/7",
    "GET /Install/api/v1/repos/Lotsa/Repo/pulls/7",
    "PATCH /Install/api/v1/repos/Lotsa/Repo/pulls/7",
  ]);
});

test("a caller abort wins over a stalled provider response and preserves its reason", async () => {
  const entered = Promise.withResolvers<null>();
  const release = Promise.withResolvers<Response>();
  const host = server(() => {
    entered.resolve(null);
    return release.promise;
  });
  const controller = new AbortController();
  const url = pullRequestUrl(`${host}/lotsa/repo/pull/1`);
  const repo = repositoryUrl(`${host}/lotsa/repo.git`);
  const read = configured(host).read({ url, repo }, controller.signal);
  try {
    await entered.promise;
    const reason = new Error("lease lost");
    controller.abort(reason);
    await expect(read).rejects.toBe(reason);
  } finally {
    release.resolve(new Response(null, { status: 503 }));
  }
});

test("a stalled provider response without a caller abort fails at the HTTP deadline", async () => {
  const release = Promise.withResolvers<Response>();
  const host = server(() => release.promise);
  const url = pullRequestUrl(`${host}/lotsa/repo/pull/1`);
  const repo = repositoryUrl(`${host}/lotsa/repo.git`);
  try {
    await expect(configured(host, undefined, 30).read({ url, repo }, SIGNAL)).rejects.toMatchObject({
      ...FAILED,
      message: "github request timed out",
    });
  } finally {
    release.resolve(new Response(null, { status: 503 }));
  }
});

test("Gitea exposes a fork on read but refuses to edit it", async () => {
  const methods: string[] = [];
  const host = server((request, origin) => {
    methods.push(request.method);
    const pr = giteaPull(origin);
    return Response.json({ ...pr, head: { ...pr.head, repo_id: 55 } });
  });
  const forge = configured(undefined, `${host}/forge`);
  const url = pullRequestUrl(`${host}/forge/lotsa/repo/pulls/1`);
  const repo = repositoryUrl(`${host}/forge/lotsa/repo.git`);
  expect(await forge.read({ url, repo }, SIGNAL)).toMatchObject({ url, is_from_fork: true });
  await expect(forge.update({ url, draft: true }, SIGNAL)).rejects.toMatchObject(FAILED);
  expect(methods).toEqual(["GET", "GET"]);
});

test("Gitea returns success after a competing PATCH only when its current state matches", async () => {
  let nextBody = "Before";
  let draft = false;
  let attempts = 0;
  const host = server((request, origin) => {
    if (request.method === "PATCH") {
      attempts += 1;
      draft = true;
      nextBody = attempts === 1 ? "Other writer's message" : "Expected";
      return new Response(null, { status: 409 });
    }
    return Response.json({
      ...giteaPull(origin),
      body: nextBody,
      draft,
      title: draft ? "WIP: Repair" : "Repair",
    });
  });
  const intent = { url: pullRequestUrl(`${host}/forge/lotsa/repo/pulls/1`), draft: true, body: "Expected" };
  const forge = configured(undefined, `${host}/forge`);
  await expect(forge.update(intent, SIGNAL)).rejects.toMatchObject(FAILED);
  expect(await forge.update(intent, SIGNAL)).toMatchObject({ draft: true, body: "Expected" });
  expect(attempts).toBe(2);
});
