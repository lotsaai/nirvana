import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { treaty } from "@elysiajs/eden";
import type { App } from "../../../packages/nirvanad/src/worker.ts";
import type { AgentSessionId, CommitId, Grant, Model, QuestionId, Result } from "../../../packages/nirvanad/src/features/contract";
import { checkpointBytes } from "./checkpoint.ts";
import { brand } from "./helpers.ts";
import { idSequence } from "./runtime.ts";

declare const WebSocket: new (url: string, options: Bun.WebSocketOptions) => WebSocket;
export const spec = { title: "probe", prompt: "work", repo: "local", base_ref: "main" };
export const client = (url: string, token: string) => treaty<App>(url, { headers: { authorization: `Bearer ${token}` }, parseDate: false });
export const tags = { os: "linux", arch: "aarch64", agents: ["pi", "claude"], type: "host" as const };
export const bid = { tags, capacity: 1, slots: 1, execution_ids: [] };

const session = brand<AgentSessionId>("domain-session");
const base = brand<CommitId>("a".repeat(40));
const commit = brand<CommitId>("b".repeat(40));
const proof = { branch: "b", commit, pr: "https://example.org/repo/pull/1" };
const usage = { input_tokens: 0, output_tokens: 0 };

type Refusal = Model["refused"]["refusal"];

export function take<T>(res: { data: T | null; error: object | null }) {
  if (res.error || res.data === null) throw new Error(JSON.stringify(res.error));
  return res.data;
}

function refused(response: { status: number; error: { value: object | string } | null }, reason: Refusal, label: string) {
  equal(response.status, reason === "bad_request" ? 400 : 409, label);
  const body = response.error?.value;
  ok(body && typeof body === "object" && "refusal" in body, label);
  equal(body.refusal, reason, label);
}

export function conflict(response: { status: number; error: { value: object | string } | null }, jobId: string, label: string) {
  equal(response.status, 409, label);
  const body = response.error?.value;
  ok(body && typeof body === "object" && "job_id" in body, label);
  equal(body.job_id, jobId, label);
}

async function bounded<T>(promise: Promise<T>, label: string) {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(label)), 3000);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function addWorker(url: string, connections: WebSocket[], host = "worker") {
  const admin = client(url, "replay");
  const { id, token } = take(await admin.workers.post({ host }));
  const issued = idSequence();
  issued(id);
  async function open(version: string, capacity = 1, socketTags: Model["socketQuery"]["tags"] = tags) {
    const query = new URLSearchParams({ version, tags: JSON.stringify(socketTags), capacity: String(capacity) });
    const socket = new WebSocket(`${url.replace(/^http/u, "ws")}/socket?${query}`, { headers: { authorization: `Bearer ${token}` } });
    connections.push(socket);
    const ready = Promise.withResolvers<Event>();
    const closed = Promise.withResolvers<CloseEvent>();
    const frames: string[] = [];
    let pong: (() => void) | undefined;
    socket.onopen = ready.resolve;
    socket.onclose = (event) => {
      ready.reject(new Error(`socket closed before registration: ${event.code}`));
      closed.resolve(event);
    };
    socket.onerror = () => ready.reject(new Error("registration failed"));
    socket.onmessage = ({ data }) => {
      if (data === "pong") pong?.();
      else {
        ok(typeof data === "string");
        frames.push(data);
      }
    };
    await bounded(ready.promise, `${host}: registration timed out`);
    return {
      socket,
      closed: closed.promise,
      async frames() {
        // Pong follows notifications already sent on this socket; no wall-clock quiet window.
        const ack = Promise.withResolvers<undefined>();
        pong = () => ack.resolve(undefined);
        socket.send("ping");
        await bounded(ack.promise, `${host}: no pong`);
        pong = undefined;
        return frames.splice(0);
      },
    };
  }
  async function presence() {
    const w = take(await admin.workers.get()).workers.find((worker) => worker.id === id);
    ok(w, `${host} missing from worker list`);
    return w;
  }
  return { id, admin, api: client(url, token), token, issued, open, presence };
}

export async function register(url: string, connections: WebSocket[]) {
  const worker = await addWorker(url, connections);
  await worker.open("current");
  return worker;
}

export async function tick(url: string, seconds = 1) {
  for (let s = 0; s < seconds; s++) equal((await fetch(`${url}/tick`, { method: "POST" })).status, 200);
}

export async function acquisition(url: string, connections: WebSocket[]) {
  const first = await register(url, connections);
  const { admin, api } = first;
  const other = await register(url, connections);
  const empty = take(await api.leases.post(bid));
  deepStrictEqual(empty.leases, []);
  const { id } = take(await admin.jobs.post(spec));
  const [original] = take(await api.leases.post(bid)).leases;
  ok(original && original.job.id === id, "identical claim must observe newly queued work");
  deepStrictEqual(take(await api.leases.post(bid)).leases, [], "identical claim must not replay an active grant");
  const finish = (g: Grant, workerApi = api) =>
    workerApi.executions({ execution_id: g.execution_id }).result.put(
      {
        job: id,
        agent: null,
        agent_session_id: null,
        reason: "failed",
        summary: "failed",
        usage,
      },
      { headers: { "lease-id": g.lease_id } },
    );
  refused(await finish(original, other.api), "no_such_execution", "worker ownership");
  await tick(url, empty.lease_ttl);
  refused(await finish(original), "lease_expired", "lease expiry at equality");
  const [replacement] = take(await api.leases.post(bid)).leases;
  ok(replacement && replacement.job.id === id, "identical claim must award expired work again");
  ok(replacement.lease_id > original.lease_id && replacement.execution_id > original.execution_id);
  refused(await finish(original), "stale_lease", "reassigned lease finish fence");
  refused(await api.leases({ lease_id: original.lease_id }).patch(), "stale_lease", "reassigned lease renew fence");
  const detail = take(await admin.jobs({ id }).get());
  equal(detail.job.status, "leased");
  deepStrictEqual(
    detail.executions.map((e) => [e.id, e.lease.id, e.lease.release_reason, e.result]),
    [
      [original.execution_id, original.lease_id, "reassigned", null],
      [replacement.execution_id, replacement.lease_id, null, null],
    ],
  );
  take(await finish(replacement));
  equal(take(await admin.jobs({ id }).get()).job.status, "failed");
}

export async function disconnectedClaim(url: string, sockets: WebSocket[]) {
  const { api, admin } = await addWorker(url, sockets);
  const { id } = take(await admin.jobs.post(spec));
  refused(await api.leases.post(bid), "not_connected", "disconnected claim");
  deepStrictEqual(take(await admin.jobs({ id }).get()).executions, []);
}

export async function connection(url: string, sockets: WebSocket[]) {
  const worker = await addWorker(url, sockets);
  const { api, admin } = worker;
  deepStrictEqual(await worker.presence(), {
    id: worker.id,
    host: "worker",
    active: false,
    version: null,
    tags: null,
    capacity: null,
    jobs: [],
  });
  const { id } = take(await admin.jobs.post(spec));
  const old = await worker.open("old");
  const [grant] = take(await api.leases.post(bid)).leases;
  ok(grant && grant.job.id === id);
  const currentTags = { ...tags, role: "light" as const };
  // Establish a live peer before eviction; a silent client can wait for TCP teardown (workerd#7566).
  await old.frames();
  equal(old.socket.readyState, old.socket.OPEN);
  const current = await worker.open("current", 3, currentTags);
  const evicted = await bounded(old.closed, "old socket was not evicted");
  ok(evicted.wasClean, "previous socket did not receive a clean close");
  deepStrictEqual(await worker.presence(), {
    id: worker.id,
    host: "worker",
    active: true,
    version: "current",
    tags: currentTags,
    capacity: 3,
    jobs: [id],
  });
  current.socket.close();
  await bounded(current.closed, "current socket did not close");
  const renew = () => api.leases({ lease_id: grant.lease_id }).patch();
  const report = api.executions({ execution_id: grant.execution_id }).result;
  await tick(url);
  refused(await renew(), "not_connected", "disconnected renewal");
  refused(
    await report.put(
      { job: id, agent: null, agent_session_id: null, reason: "failed", summary: "failed", usage },
      {
        headers: { "lease-id": grant.lease_id },
      },
    ),
    "not_connected",
    "disconnected report",
  );
  const beforeExpiry = await worker.presence();
  equal(beforeExpiry.active, false);
  deepStrictEqual(beforeExpiry.jobs, [id], "disconnect does not release a live lease");
  equal(take(await admin.jobs({ id }).get()).executions[0]?.lease.expires_at, grant.expires_at);
  await tick(url);
  deepStrictEqual((await worker.presence()).jobs, [], "expired lease must not appear in presence");
  equal(take(await admin.jobs({ id }).get()).job.status, "queued");
  await worker.open("reconnected");
  equal(take(await renew()).expires_at, grant.expires_at + 2000);
  deepStrictEqual((await worker.presence()).jobs, [id]);
  equal(take(await admin.jobs({ id }).get()).job.status, "leased");
}

export async function notifications(url: string, sockets: WebSocket[]) {
  const holder = await addWorker(url, sockets, "holder");
  const watcher = await addWorker(url, sockets, "watcher");
  const a = await holder.open("one");
  const b = await watcher.open("one");
  const { admin, api } = holder;
  const { notify_interval } = take(await api.leases.post(bid));
  equal(notify_interval, 5);
  const received = async (one: string[], two = one) => {
    const [holderFrames, watcherFrames] = await Promise.all([a.frames(), b.frames()]);
    deepStrictEqual(holderFrames, one, "holder notifications");
    deepStrictEqual(watcherFrames, two, "watcher notifications");
  };
  const { id } = take(await admin.jobs.post(spec));
  await received(["job_available"]);
  const later = take(await admin.jobs.post(spec));
  const [grant] = take(await api.leases.post(bid)).leases;
  ok(grant && grant.job.id === id);
  await received([]);
  const cancel = (jobId: typeof id) => admin.jobs({ id: jobId }).patch({ status: "cancelled" });
  equal(take(await cancel(id)).status, "cancelling");
  await received(["cancel"], []);
  equal(take(await api.leases({ lease_id: grant.lease_id }).patch()).cancelling, true);
  equal(take(await cancel(id)).status, "cancelling");
  await received([]);
  take(
    await api.executions({ execution_id: grant.execution_id }).result.put(
      {
        job: id,
        agent: null,
        agent_session_id: null,
        reason: "cancelled",
        summary: "cancelled",
        usage,
      },
      { headers: { "lease-id": grant.lease_id } },
    ),
  );
  equal(take(await admin.jobs({ id }).get()).job.status, "cancelled");
  await tick(url, notify_interval - 1);
  take(await admin.jobs.post(spec));
  await received([]);
  await tick(url);
  await received([], []); // Suppressed notifications are not deferred.
  equal(take(await cancel(later.id)).status, "cancelled");
  await received(["job_available"]);
}

async function publishing(url: string, connections: WebSocket[], targetPr?: string) {
  const worker = await register(url, connections);
  const { admin, api, token } = worker;
  const { id } = take(await admin.jobs.post(targetPr === undefined ? spec : { ...spec, target_pr: targetPr }));
  const [grant] = take(await api.leases.post(bid)).leases;
  ok(grant && grant.job.id === id);
  const route = api.executions({ execution_id: grant.execution_id });
  const headers = { "lease-id": grant.lease_id };
  take(
    await route["agent-session"].put(
      {
        agent: "pi",
        agent_session_id: session,
        workspace: { driver: "jj", path: "/w", branch: proof.branch, repoPath: "/m", baseSha: base, baseRef: "main" },
      },
      { headers },
    ),
  );
  take(await route.publishing.put({}, { headers }));
  const endpoint = `${url}/executions/${grant.execution_id}`;
  async function checkpoint() {
    const body = await checkpointBytes({ "session.jsonl": "{}\n" }, base);
    equal(
      (await fetch(`${endpoint}/checkpoint`, { method: "PUT", headers: { ...headers, authorization: `Bearer ${token}` }, body })).status,
      200,
    );
  }
  const put = (suffix: string, body: object) =>
    fetch(`${endpoint}/${suffix}`, {
      method: "PUT",
      headers: { ...headers, authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const push = () => put("branch-pushed", { branch: proof.branch, commit });
  const publish = (verified = proof) => put("published", verified);
  const result = {
    job: id,
    agent: "pi",
    agent_session_id: session,
    reason: "completed" as const,
    summary: "done",
    usage,
    pr: proof.pr,
    commit,
  };
  return {
    admin,
    id,
    grant,
    push,
    publish,
    checkpoint,
    finish: (outcome: Result = result) => route.result.put(outcome, { headers }),
    result,
  };
}

async function badTerminal(response: Response, label: string) {
  equal(response.status, 409, label);
  const body: Model["refused"] = await response.json();
  deepStrictEqual(body && typeof body === "object" && "refusal" in body && body.refusal, "bad_terminal", label);
}

export async function stagedPublication(url: string, sockets: WebSocket[]) {
  const job = await publishing(url, sockets);
  await badTerminal(await job.push(), "push without checkpoint");
  await job.checkpoint();
  await badTerminal(await job.publish(), "confirmation without push");
  equal((await job.push()).status, 200, "record push");
  await badTerminal(await job.publish({ ...proof, commit: brand<CommitId>("c".repeat(40)) }), "confirmation commit differs from push");
  await badTerminal(await job.publish({ ...proof, branch: "other" }), "confirmation branch differs from push");
  refused(await job.finish(), "bad_terminal", "settlement with an unverified push");
  equal((await job.publish()).status, 200, "confirm matching push");
  equal((await job.publish()).status, 200, "repeat matching confirmation");
  refused(await job.finish({ ...job.result, pr: `${proof.pr}2` }), "bad_request", "settlement contradicts the verified PR");
  take(await job.finish());
  equal(take(await job.admin.jobs({ id: job.id }).get()).job.status, "completed");
}

async function checkAddress(job: Awaited<ReturnType<typeof publishing>>, reason: Refusal) {
  const { commit: _commit, ...result } = job.result;
  const pr = `${proof.pr}2`;
  refused(await job.finish({ ...result, pr }), reason, "unverified completed PR");
  refused(
    await job.finish({
      ...result,
      pr,
      reason: "input_required",
      question: {
        id: brand<QuestionId>("q"),
        text: "continue?",
        execution_id: job.grant.execution_id,
        branch: proof.branch,
        commit: base,
      },
    }),
    reason,
    "unverified question PR",
  );
  equal(take(await job.admin.jobs({ id: job.id }).get()).job.status, "publishing");
}

export async function inventedPR(url: string, sockets: WebSocket[]) {
  const job = await publishing(url, sockets);
  await job.checkpoint();
  await checkAddress(job, "bad_terminal");
}

export async function unchangedTarget(url: string, sockets: WebSocket[]) {
  const job = await publishing(url, sockets, proof.pr);
  await job.checkpoint();
  const { commit: _commit, ...result } = job.result;
  await checkAddress(job, "bad_request");
  take(await job.finish(result));
  const state = take(await job.admin.jobs({ id: job.id }).get());
  equal(state.job.status, "completed", "existing PR does not imply a push");
  deepStrictEqual(state.executions[0]?.result, result);
}

export async function missingPush(url: string, sockets: WebSocket[], question: boolean) {
  const job = await publishing(url, sockets);
  await job.checkpoint();
  const { commit, ...common } = job.result;
  const finish = question
    ? job.finish({
        ...common,
        reason: "input_required",
        summary: "continue?",
        question: { id: brand<QuestionId>("q"), text: "continue?", execution_id: job.grant.execution_id, branch: proof.branch, commit },
      })
    : job.finish();
  refused(await finish, "bad_terminal", "finish without branch_pushed");
  const state = take(await job.admin.jobs({ id: job.id }).get());
  equal(state.job.status, "publishing");
  equal(state.executions[0]?.result, null);
  deepStrictEqual(take(await job.admin.jobs({ id: job.id }).comments.get()).comments, []);
}

export async function unverifiedSettlement(url: string, sockets: WebSocket[]) {
  const job = await publishing(url, sockets, proof.pr);
  await job.checkpoint();
  equal((await job.push()).status, 200, "record push before unverified settlement");
  refused(await job.finish(), "bad_terminal", "unverified commit settlement");
  const state = take(await job.admin.jobs({ id: job.id }).get());
  equal(state.job.status, "publishing");
  equal(state.executions[0]?.result, null);
}

export async function foreignClaim(url: string, sockets: WebSocket[]) {
  const owner = await register(url, sockets);
  const other = await register(url, sockets);
  const { id } = take(await owner.admin.jobs.post(spec));
  const [running] = take(await owner.api.leases.post(bid)).leases;
  ok(running && running.job.id === id);
  const queued = take(await owner.admin.jobs.post(spec));
  refused(
    await other.api.leases.post({ ...bid, execution_ids: [running.execution_id] }),
    "no_such_execution",
    "foreign execution in claim",
  );
  equal(take(await other.admin.jobs({ id: queued.id }).get()).job.status, "queued");
  equal(take(await other.api.leases.post(bid)).leases[0]?.job.id, queued.id);
}

export async function reportConflicts(url: string, sockets: WebSocket[], mode: "start" | "failed" | "cancelled") {
  const { admin, api, token } = await register(url, sockets);
  const { id } = take(await admin.jobs.post({ ...spec, required_tags: { agents: ["pi", "claude"] } }));
  const [grant] = take(await api.leases.post(bid)).leases;
  ok(grant && grant.job.id === id);
  const route = api.executions({ execution_id: grant.execution_id });
  const headers = { "lease-id": grant.lease_id };
  const workspace = { driver: "jj", path: "/w", branch: "b", repoPath: "/m", baseSha: base, baseRef: "main" };
  const started = { agent: "pi", agent_session_id: session, workspace };
  take(await route["agent-session"].put(started, { headers }));
  const changed = [{ agent_session_id: brand<AgentSessionId>("another") }, { agent: "claude" }];
  if (mode === "start") {
    take(await route["agent-session"].put(started, { headers }));
    for (const patch of [...changed, { workspace: { ...workspace, path: "/other", baseSha: commit } }]) {
      refused(await route["agent-session"].put({ ...started, ...patch }, { headers }), "bad_request", "conflicting job_started");
    }
  } else {
    if (mode === "cancelled") equal(take(await admin.jobs({ id }).patch({ status: "cancelled" })).status, "cancelling");
    const result = { job: id, reason: mode, agent: "pi", agent_session_id: session, summary: mode, usage };
    for (const patch of [
      ...changed,
      { pr: proof.pr },
      { commit },
      { question: { id: "q", text: "why?", branch: "b", commit, execution_id: grant.execution_id } },
    ]) {
      const response: Response = await fetch(`${url}/executions/${grant.execution_id}/result`, {
        method: "PUT",
        headers: { ...headers, authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ ...result, ...patch }),
      });
      equal(response.status, 400, `${mode}: conflicting ${Object.keys(patch)[0]}`);
      const body: { refusal: string } = await response.json();
      equal(body.refusal, "bad_request");
    }
  }
  const state = take(await admin.jobs({ id }).get());
  equal(state.job.status, mode === "cancelled" ? "cancelling" : "running");
  const [execution] = state.executions;
  ok(execution);
  equal(execution.agent, "pi");
  equal(execution.agent_session_id, session);
  deepStrictEqual(execution.workspace, workspace);
  equal(execution.result, null);
  deepStrictEqual(take(await admin.jobs({ id }).comments.get()).comments, []);
  if (mode !== "start") {
    take(await route.result.put({ job: id, reason: mode, agent: "pi", agent_session_id: session, summary: mode, usage }, { headers }));
    equal(take(await admin.jobs({ id }).get()).job.status, mode);
  }
}

export async function queueNotifications(url: string, sockets: WebSocket[]) {
  const worker = await addWorker(url, sockets);
  const socket = await worker.open("queue");
  const { admin, api } = worker;
  const { notify_interval } = take(await api.leases.post(bid));
  const cancel = (id: Grant["job"]["id"]) => admin.jobs({ id }).patch({ status: "cancelled" });
  const first = take(await admin.jobs.post(spec));
  const second = take(await admin.jobs.post(spec));
  const third = take(await admin.jobs.post(spec));
  deepStrictEqual(await socket.frames(), ["job_available"]);
  await tick(url, notify_interval);
  const [grant] = take(await api.leases.post(bid)).leases;
  ok(grant && grant.job.id === first.id);
  take(
    await api
      .executions({ execution_id: grant.execution_id })
      .result.put(
        { job: first.id, agent: null, agent_session_id: null, reason: "failed", summary: "failed", usage },
        { headers: { "lease-id": grant.lease_id } },
      ),
  );
  deepStrictEqual(await socket.frames(), ["job_available"], "claim leaving queued work");
  await tick(url, notify_interval);
  equal((await admin.jobs({ id: second.id }).delete()).status, 204);
  deepStrictEqual(await socket.frames(), ["job_available"], "delete leaving queued work");
  await tick(url, notify_interval);
  equal(take(await cancel(third.id)).status, "cancelled");
  deepStrictEqual(await socket.frames(), [], "cancel of last queued job");
  const last = take(await admin.jobs.post(spec));
  deepStrictEqual(await socket.frames(), ["job_available"]);
  await tick(url, notify_interval);
  equal((await admin.jobs({ id: last.id }).delete()).status, 204);
  deepStrictEqual(await socket.frames(), [], "delete of last queued job");
  take(await admin.jobs.post(spec));
  deepStrictEqual(await socket.frames(), ["job_available"]);
  await tick(url, notify_interval);
  take(await api.leases.post(bid));
  deepStrictEqual(await socket.frames(), [], "claim of last queued job");
}

export async function replyPR(url: string, sockets: WebSocket[]) {
  const job = await publishing(url, sockets);
  await job.checkpoint();
  equal((await job.push()).status, 200);
  equal((await job.publish()).status, 200);
  const { commit, ...common } = job.result;
  take(
    await job.finish({
      ...common,
      reason: "input_required",
      summary: "continue?",
      question: { id: brand<QuestionId>("q"), text: "continue?", execution_id: job.grant.execution_id, branch: proof.branch, commit },
    }),
  );
  const { admin } = job;
  const target = { ...spec, target_pr: proof.pr };
  const source = admin.jobs({ id: job.id });
  const before = take(await source.comments.get()).comments;
  const blocker = take(await admin.jobs.post(target));
  const reply = () => source.comments.post({ text: "continue", key: "answer" });
  conflict(await reply(), blocker.id, "refused reply names competing job");
  deepStrictEqual(take(await source.comments.get()).comments, before, "refused reply must roll back its comment");
  equal(take(await admin.questions.get()).questions[0]?.job_id, job.id);
  equal((await admin.jobs({ id: blocker.id }).delete()).status, 204);
  const watcher = await addWorker(url, sockets, "observer");
  const socket = await watcher.open("continuation");
  await tick(url, 5);
  const child = take(await reply());
  ok(child.reply_id);
  deepStrictEqual(await socket.frames(), ["job_available"], "reply notification");
  equal(take(await admin.jobs({ id: child.id }).get()).job.target_pr, proof.pr);
  conflict(await admin.jobs.post(target), child.id, "reply reserves the PR");
  equal(take(await admin.jobs({ id: child.id }).patch({ status: "cancelled" })).status, "cancelled");
  await tick(url, 5);
  deepStrictEqual(await socket.frames(), []);
  const again = take(await admin.comments({ id: child.reply_id }).jobs.post({}));
  deepStrictEqual(await socket.frames(), ["job_available"], "resume-again notification");
  equal(take(await admin.jobs({ id: again.id }).get()).job.target_pr, proof.pr);
  conflict(await admin.jobs.post(target), again.id, "resumed job reserves the PR");
}

export async function openPR(url: string, sockets: WebSocket[]) {
  const job = await publishing(url, sockets);
  await job.checkpoint();
  equal((await job.push()).status, 200, "record push before opening PR");
  equal((await job.publish()).status, 200, "register opened PR");
  const target = { ...spec, target_pr: proof.pr, key: "target-opened-pr" };
  conflict(await job.admin.jobs.post(target), job.id, "publication must occupy its PR before settlement");
  equal(take(await job.admin.jobs({ id: job.id }).get()).job.status, "publishing");
  take(await job.finish());
  const created = take(await job.admin.jobs.post(target));
  ok(created.created && created.id > job.id, "settlement releases the opened PR");
}
