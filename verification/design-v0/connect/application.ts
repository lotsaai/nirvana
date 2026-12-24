import { StateMismatchError } from "@firfi/quint-connect";
import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { rmSync } from "node:fs";
import { idSequence, withControl } from "./runtime.ts";
import { join } from "node:path";
import type { Transcript } from "../../../packages/agents/src/index.ts";
import { checkpointBytes, checkTranscript } from "./checkpoint.ts";
import { brand, must } from "./helpers.ts";
import { treaty } from "@elysiajs/eden";
import type { App } from "../../../packages/nirvanad/src/worker.ts";
import type { AgentSessionId, CommitId, Grant, QuestionId, Result } from "../../../packages/nirvanad/src/features/contract";
import { deleteReport, insertGrant, openWorkerDb, pendingReports, saveReport } from "../../../packages/workspaced/src/features/record";
import { applicationScenarios, generators, replay, type Command, type Lease, type Observation } from "./ledger.ts";

// The DOM declaration hides Bun's authenticated client overload.
declare const WebSocket: new (url: string, options: Bun.WebSocketOptions) => WebSocket;

const tags = { os: "linux", arch: "x86_64", agents: ["pi"], type: "host" as const };
const epoch = 1_800_000_000_000;
const phases = {
  queued: "Queued",
  leased: "Leased",
  running: "Running",
  publishing: "Publishing",
  cancelling: "Cancelling",
  completed: "Ended(Completed)",
  failed: "Ended(Failed)",
  cancelled: "Ended(Cancelled)",
  input_required: "Ended(InputRequired)",
};

function data<T>(reply: { data: T | null; error: object | null }): T {
  if (reply.error || reply.data === null) throw new Error(JSON.stringify(reply.error));
  return reply.data;
}

function refusal(error: { status: string | number; value: object | string }) {
  if (
    (error.status === 409 || error.status === 400) &&
    typeof error.value === "object" &&
    error.value !== null &&
    "refusal" in error.value &&
    typeof error.value.refusal === "string"
  )
    return error.value.refusal;
  throw new Error(JSON.stringify(error));
}

async function reportRefusal(response: Response, endpoint: string) {
  const body: { refusal?: string } = await response.json();
  if (
    (response.status === 400 || response.status === 409) &&
    body &&
    typeof body === "object" &&
    "refusal" in body &&
    typeof body.refusal === "string"
  )
    return body.refusal;
  throw new Error(`${endpoint}: HTTP ${response.status} ${JSON.stringify(body)}`);
}

type PublicationState = Pick<Lease, "pushed" | "published">;

function publication(step: string | null, branch: string | null, commit: string | null, pr: string | null): PublicationState {
  if (step === null || step === "publishing") {
    deepStrictEqual([branch, commit, pr], [null, null, null]);
    return {};
  }
  ok(step === "branch_pushed" || step === "pr_created", `invalid publication step ${String(step)}`);
  ok(typeof branch === "string" && typeof commit === "string");
  const pushed = { branch, commit };
  if (step === "branch_pushed") {
    equal(pr, null);
    return { pushed };
  }
  ok(typeof pr === "string");
  return { pushed, published: { ...pushed, pr } };
}

type Snapshot = {
  jobs: { id: string; status: keyof typeof phases; reply_id: string | null }[];
  leases: {
    id: string;
    worker_id: string;
    job_id: string;
    expires_at: number;
    released_at: number | null;
    release_reason: string | null;
  }[];
  executions: {
    id: string;
    job_id: string;
    worker_id: string;
    lease_id: string;
    agent: string | null;
    agent_session_id: string | null;
    workspace: string | null;
    publication?: "publishing" | "branch_pushed" | "pr_created" | null;
    branch?: string | null;
    commit?: string | null;
    pr?: string | null;
    result: string | null;
  }[];
  comments: { id: string; job_id: string; text: string; author: string }[];
  workers: { id: string }[];
  writes: { execution_id: string }[];
};

const outcomes = { completed: "Completed", failed: "Failed", cancelled: "Cancelled", input_required: "InputRequired" };
const workspace = { driver: "jj", path: "/w", branch: "b", repoPath: "/m", baseSha: brand<CommitId>("a".repeat(40)), baseRef: "main" };
const authorization = { authorization: "Bearer replay" };
const pr = "https://example.org/repo/pull/1";

async function observe(url: string): Promise<Snapshot> {
  const response = await fetch(`${url}/observe`);
  equal(response.status, 200);
  return response.json();
}

async function checkpoints(url: string): Promise<string[]> {
  const response = await fetch(`${url}/checkpoints`);
  equal(response.status, 200);
  return response.json();
}

type Application = { execute(input: Command): Promise<Observation>; close(): void };

async function application(url: string, dir: string, connections: WebSocket[]): Promise<Application> {
  const client = (token: string) => treaty<App>(url, { headers: { authorization: `Bearer ${token}` }, parseDate: false });
  const admin = client("replay");
  const issued = idSequence();
  const symbols = new Map<string, bigint>();
  const symbol = (id: string) => {
    const value = symbols.get(id);
    ok(value, `unrecognized id ${id}`);
    return value;
  };
  async function connect(host: string) {
    const { id, token } = data(await admin.workers.post({ host }));
    issued(id);
    return { id, token, api: client(token), socket: await openSocket(token) };
  }
  async function openSocket(token: string) {
    const query = new URLSearchParams({ version: "1", tags: JSON.stringify(tags), capacity: "1" });
    const socket = new WebSocket(`${url.replace(/^http/u, "ws")}/socket?${query}`, { headers: { authorization: `Bearer ${token}` } });
    connections.push(socket);
    const ready = Promise.withResolvers<Event>();
    socket.onopen = ready.resolve;
    socket.onerror = () => ready.reject(new Error("worker socket failed"));
    await ready.promise;
    return socket;
  }
  const workers = [await connect("first"), await connect("second")];
  deepStrictEqual((await observe(url)).workers.map((worker) => worker.id).sort(), workers.map((worker) => worker.id).sort());
  const { id } = data(
    await admin.jobs.post({ title: "replay", prompt: "offline", repo: "local", base_ref: "main", required_tags: { agents: ["pi"] } }),
  );
  issued(id);
  const grants = new Map<bigint, Grant>();
  const uploads = new Map<string, { archive: Uint8Array; transcript: Transcript }>();
  let next = 2n;
  const path = join(dir, "worker.db");
  const session = brand<AgentSessionId>("session");
  const started = new Set<string>();
  const accepted = new Map<string, Result>();
  let now = 0n;
  let previous: Snapshot | undefined;
  let local = openWorkerDb(path);

  async function rpc(input: Extract<Command, { kind: "Rpc" }>) {
    const worker = workers[Number(input.worker) - 1];
    ok(worker);
    const { api } = worker;
    if (input.variant === "offline" && worker.socket.readyState === worker.socket.OPEN) {
      const closed = Promise.withResolvers<Event>();
      worker.socket.onclose = closed.resolve;
      worker.socket.close();
      await closed.promise;
    } else if (input.variant !== "offline" && worker.socket.readyState === worker.socket.CLOSED)
      worker.socket = await openSocket(worker.token);
    if (input.op === "Inspect") {
      const detail = await admin.jobs({ id }).get();
      if (detail.error?.status === 404) return "absent";
      const job = data(detail);
      equal(job.job.id, id);
      equal(job.executions.length, grants.size);
      const response = await fetch(`${url}/jobs/${id}/transcript`, { headers: authorization });
      const latest = [...uploads.keys()].sort().at(-1);
      equal(response.status, latest ? 200 : 404);
      if (latest) await checkTranscript(response, must(uploads.get(latest), "latest checkpoint").transcript);
      return "ok";
    }
    if (input.op === "Delete") {
      const response = await admin.jobs({ id }).delete();
      if (response.status === 204) return "deleted";
      equal(response.status, 409);
      return "denied";
    }
    if (input.op === "Cancel") {
      const status = data(await admin.jobs({ id }).patch({ status: "cancelled" })).status;
      return status === previous?.jobs[0]?.status ? "unchanged" : status;
    }
    if (input.op === "Claim") {
      if (input.variant === "noTags" || input.variant === "badSlots") {
        const response = await fetch(`${url}/leases`, {
          method: "POST",
          headers: { authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
          body: JSON.stringify({
            tags: input.variant === "noTags" ? {} : tags,
            capacity: 1,
            slots: input.variant === "badSlots" ? 2 : 1,
            execution_ids: [],
          }),
        });
        equal(response.status, 400);
        return reportRefusal(response, "lease_acquire");
      }
      const reply = await api.leases.post({ tags, capacity: 1, slots: 1, execution_ids: [] });
      if (reply.error) return refusal(reply.error);
      const claim = data(reply);
      equal(claim.lease_ttl, 2);
      const [grant] = claim.leases;
      if (!grant) return "empty";
      equal(claim.leases.length, 1);
      equal(grant.job.id, id);
      if (input.delivered) ok(insertGrant(local.db, grant, claim.lease_ttl));
      issued(grant.lease_id);
      issued(grant.execution_id);
      grants.set(next, grant);
      symbols.set(grant.lease_id, next++);
      symbols.set(grant.execution_id, next++);
      return "granted";
    }
    const grant = grants.get(input.token);
    ok(grant);
    const { execution_id, lease_id } = grant;
    if (input.op === "Renew") {
      const answer = await api.leases({ lease_id }).patch();
      if (answer.error) return refusal(answer.error);
      equal(answer.data.expires_at, epoch + Number(now + 2n) * 1000);
      return answer.data.cancelling ? "cancelling" : "renewed";
    }
    const route = api.executions({ execution_id });
    const headers = { "lease-id": lease_id };
    if (input.op === "Start") {
      const body = { agent: input.variant === "wrongAgent" ? "claude" : "pi", agent_session_id: session, workspace };
      const answer = await route["agent-session"].put(body, { headers });
      if (answer.error) return refusal(answer.error);
      started.add(execution_id);
      return answer.data.cancelling ? "cancelling" : "ok";
    }
    if (input.op === "Read" || input.op === "Upload") {
      const source = input.variant === "previous" ? grants.get(2n)?.execution_id : execution_id;
      ok(source);
      const transcript = {
        "session.jsonl": `${JSON.stringify({ session, source })}\n`,
        "tools/part.jsonl": `${JSON.stringify({ source, tool: "git" })}\n`,
      };
      const bytes = input.op === "Upload" ? await checkpointBytes(transcript, workspace.baseSha) : undefined;
      const response = await fetch(`${url}/executions/${source}/checkpoint`, {
        method: input.op === "Read" ? "GET" : "PUT",
        headers: { ...headers, authorization: `Bearer ${worker.token}` },
        body: bytes,
      });
      if (response.status !== 200) return reportRefusal(response, "checkpoint");
      if (input.op === "Read") deepStrictEqual(new Uint8Array(await response.arrayBuffer()), uploads.get(source)?.archive);
      else {
        const stored = await fetch(`${url}/executions/${source}/transcript`, { headers: authorization });
        equal(stored.status, 200);
        ok(bytes);
        await checkTranscript(stored, transcript);
        uploads.set(source, { archive: bytes, transcript });
      }
      return "ok";
    }
    if (input.op === "Publish" || input.op === "Pushed" || input.op === "Published") {
      const reference = { branch: "b", commit: (input.variant === "mismatch" ? "c" : "b").repeat(40) };
      const endpoint = input.op === "Publish" ? "publishing" : input.op === "Pushed" ? "branch-pushed" : "published";
      const response = await fetch(`${url}/executions/${execution_id}/${endpoint}`, {
        method: "PUT",
        headers: { ...headers, authorization: `Bearer ${worker.token}`, "content-type": "application/json" },
        body: JSON.stringify(
          input.op === "Published" ? { ...reference, pr } : input.op === "Pushed" || input.variant === "extra" ? reference : {},
        ),
      });
      return response.status === 200 ? "ok" : reportRefusal(response, endpoint);
    }
    equal(input.op, "Finish");
    const common = {
      job: id,
      agent: started.has(execution_id) ? "pi" : null,
      agent_session_id: started.has(execution_id) ? session : null,
      usage: { input_tokens: 0, output_tokens: 0 },
    };
    const result: Result =
      input.variant === "question" || input.variant === "pushedQuestion"
        ? {
            ...common,
            agent: "pi",
            agent_session_id: session,
            reason: "input_required",
            summary: "Which branch?",
            ...(input.variant === "pushedQuestion" ? { pr } : {}),
            question: {
              id: brand<QuestionId>("q"),
              text: "Which branch?",
              execution_id,
              ...(input.variant === "pushedQuestion"
                ? { branch: workspace.branch, commit: brand<CommitId>("b".repeat(40)) }
                : { commit: workspace.baseSha }),
            },
          }
        : input.variant === "completed"
          ? { ...common, agent: "pi", agent_session_id: session, reason: "completed", summary: "done" }
          : input.variant === "verified"
            ? {
                ...common,
                agent: "pi",
                agent_session_id: session,
                reason: "completed",
                summary: "done",
                pr,
                commit: brand<CommitId>("b".repeat(40)),
              }
            : input.variant === "cancelled"
              ? { ...common, reason: "cancelled", summary: "stopped" }
              : { ...common, reason: "failed", summary: "failed" };
    if (!pendingReports(local.db, execution_id).length) {
      saveReport(local.db, { id: execution_id, leaseId: lease_id }, { kind: "job_finished", body: result });
    }
    const [report] = pendingReports(local.db, execution_id);
    ok(report?.kind === "job_finished");
    deepStrictEqual(report.body, result);
    equal(report.leaseId, lease_id);
    const answer = await route.result.put(report.body, { headers });
    if (answer.error) {
      deleteReport(local.db, execution_id, report.kind);
      return refusal(answer.error);
    }
    if (!accepted.has(execution_id)) accepted.set(execution_id, report.body);
    if (input.delivered) {
      deleteReport(local.db, execution_id, report.kind);
      deepStrictEqual(pendingReports(local.db, execution_id), []);
    } else {
      local.sqlite.close();
      local = openWorkerDb(path);
      deepStrictEqual(pendingReports(local.db, execution_id), [report]);
    }
    return "ok";
  }

  async function execute(input: Command): Promise<Observation> {
    let code = "init";
    if (input.kind === "Tick") {
      const response = await fetch(`${url}/tick`, { method: "POST" });
      equal(await response.text(), String(epoch + Number(++now) * 1000));
      code = "tick";
    } else if (input.kind === "Rpc") code = await rpc(input);
    const state = await observe(url);
    const stored = await checkpoints(url);
    deepStrictEqual(stored, [...uploads.keys()].sort(), "checkpoint contents changed independently of upload");
    if (input.kind === "Tick") deepStrictEqual(state, previous, "clock advance mutated durable state");
    const [job] = state.jobs;
    equal(state.jobs.length, job ? 1 : 0);
    if (job) {
      equal(job.id, id);
      equal(job.reply_id, null);
    }
    equal(state.leases.length, state.executions.length);
    equal(state.executions.length, grants.size);
    const leases = state.executions.map((row): Lease => {
      const lease = state.leases.find((entry) => entry.id === row.lease_id);
      ok(lease);
      const token = symbol(lease.id);
      const grant = grants.get(token);
      ok(grant);
      equal(row.id, grant.execution_id);
      equal(row.worker_id, lease.worker_id);
      equal(lease.job_id, id);
      equal(row.job_id, id);
      const owner = workers.findIndex((worker) => worker.id === row.worker_id);
      ok(owner >= 0);
      const reason = lease.release_reason;
      equal(lease.released_at === null, reason === null);
      const result = accepted.get(row.id);
      deepStrictEqual(row.result === null ? null : JSON.parse(row.result), result ?? null);
      deepStrictEqual(row.workspace === null ? null : JSON.parse(row.workspace), row.agent === null ? null : workspace);
      equal(row.agent === null, row.agent_session_id === null);
      const source: object | undefined = grant.publishing;
      let recovery;
      let inherited: PublicationState = {};
      if (source && !row.agent) {
        ok("execution_id" in source && typeof source.execution_id === "string", "missing publication source in grant");
        ok("publication" in source && typeof source.publication === "string", "missing last publication step in grant");
        const branch = "branch" in source ? source.branch : null;
        const commit = "commit" in source ? source.commit : null;
        const pr = "pr" in source ? source.pr : null;
        ok(branch === null || typeof branch === "string");
        ok(commit === null || typeof commit === "string");
        ok(pr === null || typeof pr === "string");
        inherited = publication(source.publication, branch, commit, pr);
        recovery = { origin: symbol(source.execution_id) };
      }
      const priorPush = row.publication === "pr_created" ? inherited.pushed : undefined;
      const publicationState = publication(
        row.publication ?? null,
        row.branch ?? priorPush?.branch ?? null,
        row.commit ?? priorPush?.commit ?? null,
        row.pr ?? null,
      );
      return {
        owner: BigInt(owner + 1),
        token,
        eid: symbol(row.id),
        deadline: BigInt((lease.expires_at - epoch) / 1000),
        release: reason === "cancelled" ? "Aborted" : reason ? reason.charAt(0).toUpperCase() + reason.slice(1) : "Live",
        ...(row.agent && row.agent_session_id ? { session: { agent: row.agent, id: row.agent_session_id } } : {}),
        ...(result ? { result: outcomes[result.reason] } : {}),
        ...(recovery ? { recovery } : {}),
        ...(row.publication && (!recovery || row.publication === "publishing") ? { publishing: true as const } : {}),
        ...inherited,
        ...publicationState,
      };
    });
    const [comment] = state.comments;
    const question = [...accepted.values()].find((value) => value.reason === "input_required")?.question;
    equal(state.comments.length, question ? 1 : 0);
    if (comment) {
      if (!previous?.comments.length) issued(comment.id);
      deepStrictEqual(comment, previous?.comments[0] ?? comment);
      equal(comment.job_id, id);
      equal(comment.author, "agent");
      equal(comment.text, question?.text);
    }
    previous = state;
    return {
      code,
      now,
      received: input.kind === "Rpc" && input.delivered,
      phase: job ? phases[job.status] : "Removed",
      latest: leases.pop() ?? { token: 0n, eid: 0n, owner: 0n, deadline: 0n, release: "Aborted" },
      prior: leases,
      settlements: BigInt(state.writes.length),
      checkpoints: stored.map(symbol),
      ...(question && comment ? { question: { origin: symbol(question.execution_id), text: comment.text, commit: question.commit } } : {}),
    };
  }
  return { execute, close: () => local.sqlite.close() };
}

await withControl(async (url, dir, connections) => {
  equal(await (await fetch(`${url}/monitor`)).text(), "ready");
  let target: Application | undefined;
  try {
    for (const name of [...applicationScenarios, ...generators]) {
      let command: Command | undefined;
      try {
        const count = await replay(name, async (input) => {
          command = input;
          if (input.kind === "Reset") {
            target?.close();
            target = undefined;
            for (const socket of connections.splice(0)) socket.close();
            for (const file of ["worker.db", "worker.db-shm", "worker.db-wal"]) rmSync(join(dir, file), { force: true });
            const reset = await fetch(`${url}/reset`, { method: "POST" });
            equal(reset.status, 200);
            equal(await reset.text(), String(epoch));
            deepStrictEqual(await observe(url), { jobs: [], leases: [], executions: [], comments: [], workers: [], writes: [] });
            deepStrictEqual(await checkpoints(url), []);
            target = await application(url, dir, connections);
          }
          ok(target);
          return target.execute(input);
        });
        console.log(`PASS application ${name} (${count} snapshots)`);
      } catch (error) {
        process.exitCode = 1;
        if (error instanceof StateMismatchError)
          console.error(`FAIL application ${name} step ${error.stepIndex}`, { command, expected: error.expected, actual: error.actual });
        else if (error instanceof AggregateError) {
          console.error(`FAIL application ${name}: ${error.message}`);
          for (const failure of error.errors) console.error(failure);
        } else console.error(`ERROR application ${name}`, command, error);
      }
    }
  } finally {
    target?.close();
  }
});
