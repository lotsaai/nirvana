import { deepStrictEqual, equal, ok, rejects } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { AgentSessionId, CommitId, Grant, JobId, QuestionId, WorkerTags } from "../../../packages/nirvanad/src/features/contract";
import {
  acquisition,
  adminArchiveAccess,
  agentChoice,
  checkpointReplay,
  foreignClaim,
  reportConflicts,
  queueNotifications,
  replyPR,
  bid,
  client,
  conflict,
  connection,
  disconnectedClaim,
  notifications,
  invalidKeys,
  invalidPages,
  inventedPR,
  listPages,
  questionPages,
  missingPush,
  openPR,
  register,
  spec,
  stagedPublication,
  tags,
  take,
  tick,
  unchangedTarget,
  unverifiedSettlement,
} from "./domain-probes.ts";
import { checkpointBytes } from "./checkpoint.ts";
import { brand } from "./helpers.ts";
import { withControl } from "./runtime.ts";

// Match Queue.work by UUID order, deliberately different from priority order.
async function fleet(url: string, dir: string, connections: WebSocket[], role: NonNullable<WorkerTags["role"]>) {
  const { admin, api, issued } = await register(url, connections);
  const ids = new Map<JobId, number>();
  for (const [key, priority, weight] of [
    [4, 80, 2],
    [5, 99, 1],
    [8, 60, 6],
    [9, 50, 3],
    [10, 50, 1],
    [12, 50, 1],
  ] as const) {
    const required_tags = key === 5 ? { gpu: ["A"] } : key === 12 ? { agents: ["pi"] } : {};
    const { id } = take(await admin.jobs.post({ ...spec, priority, weight, required_tags }));
    issued(id);
    ids.set(id, key);
  }
  const name = role === "neutral" ? "heldTest" : `${role}Test`;
  execFileSync(
    "quint",
    [
      "test",
      "Queue.qnt",
      "--main",
      "SmallFleet",
      "--match",
      `^${name}$`,
      "--seed",
      "0xf13",
      "--max-samples",
      "1",
      "--out-itf",
      join(dir, "{test}.itf.json"),
    ],
    { cwd: join(import.meta.dir, "../model"), stdio: "inherit" },
  );
  const trace: { states: Record<string, { targets: { "#set": { "#bigint": string }[] } }>[] } = await Bun.file(
    join(dir, `${name}.itf.json`),
  ).json();
  equal(trace.states.length, role === "neutral" ? 3 : 2);
  let held: Grant[] = [];
  for (const state of trace.states.slice(1)) {
    if (held.length) await tick(url, 3);
    const expected = state["SmallFleet::Dispatch::tx"]?.targets["#set"].map((entry) => Number(entry["#bigint"]));
    ok(expected && expected.length > 0, `missing dispatch oracle: ${Object.keys(state)}`);
    const request = {
      tags: { ...tags, role },
      capacity: 5,
      slots: role === "heavy" ? 5 : 4,
      execution_ids: held.map((a) => a.execution_id),
    };
    const allocation = take(await api.leases.post(request));
    const { leases } = allocation;
    deepStrictEqual(new Set(leases.map((a) => ids.get(a.job.id))), new Set(expected), `dispatch ${role}`);
    equal(leases.length, expected.length);
    for (const lease of leases) {
      issued(lease.lease_id);
      issued(lease.execution_id);
      const { executions } = take(await admin.jobs({ id: lease.job.id }).get());
      equal(executions.at(-1)?.id, lease.execution_id);
      equal(executions.at(-1)?.lease.id, lease.lease_id);
    }
    const [worker] = take(await admin.workers.get()).workers;
    deepStrictEqual(new Set(worker?.jobs), new Set(leases.map((a) => a.job.id)));
    held = leases;
  }
}

function refusedReuse(status: number) {
  ok(status >= 400 && status < 500 && status !== 419 && status !== 429, `request UUID reused: HTTP ${status}`);
}

async function requestIdentity(url: string) {
  const admin = client(url, "replay");
  const request = { ...spec, key: crypto.randomUUID() };
  const first = take(await admin.jobs.post(request));
  equal(take(await admin.jobs.post(request)).id, first.id);
  equal(take(await admin.jobs.post(request)).id, first.id);
  refusedReuse((await admin.jobs.post({ ...request, title: "a different job" })).status);
  deepStrictEqual(
    take(await admin.jobs.get()).jobs.map((job) => job.id),
    [first.id],
  );
}

async function registry(url: string) {
  const admin = client(url, "replay");
  const target_pr = "https://example.org/a/pull/1";
  const job = { ...spec, target_pr, key: crypto.randomUUID() };
  const first = take(await admin.jobs.post(job));
  equal(take(await admin.jobs.post(job)).id, first.id);
  conflict(await admin.jobs.post({ ...job, key: crypto.randomUUID() }), first.id, "target PR exclusivity");
  equal((await admin.jobs({ id: first.id }).delete()).status, 204);
  const second = take(await admin.jobs.post(job));
  ok(second.id > first.id);
  equal(take(await admin.jobs({ id: second.id }).patch({ status: "cancelled" })).status, "cancelled");
  const third = take(await admin.jobs.post({ ...job, key: crypto.randomUUID() }));
  ok(third.id > second.id);
  equal(take(await admin.jobs.post(job)).id, second.id);
  const a = take(await admin.jobs.post(spec));
  const b = take(await admin.jobs.post(spec));
  ok(a.id < b.id);
  const listed = take(await admin.jobs.get()).jobs;
  deepStrictEqual(
    listed.map((j) => j.id),
    [second.id, third.id, a.id, b.id],
    "jobs in UUID order",
  );
}

async function dialogue(url: string, connections: WebSocket[], takeover = false) {
  const { admin, api, token, issued } = await register(url, connections);
  const claim = async (id: JobId) => {
    const [g] = take(await api.leases.post(bid)).leases;
    ok(g && g.job.id === id);
    issued(g.lease_id);
    issued(g.execution_id);
    return g;
  };
  const commit = brand<CommitId>("b".repeat(40));
  const session = brand<AgentSessionId>("question-session");
  const common = { agent: "pi", agent_session_id: session, usage: { input_tokens: 3, output_tokens: 1 } };
  const { id } = take(await admin.jobs.post({ ...spec, required_tags: { agents: ["pi", "claude"] } }));
  issued(id);
  let grant = await claim(id);
  let source: { path: string; bytes: Uint8Array } | undefined;
  for (const prompt of ["first?", "follow-up?"]) {
    const { execution_id, lease_id, job } = grant;
    const headers = { "lease-id": lease_id };
    const route = api.executions({ execution_id });
    take(
      await route["agent-session"].put(
        {
          agent: "pi",
          agent_session_id: session,
          workspace: {
            driver: "jj",
            path: "/w",
            branch: "b",
            repoPath: "/m",
            baseSha: commit,
            baseRef: "main",
          },
        },
        { headers },
      ),
    );
    take(await route.publishing.put({}, { headers }));
    const bytes = await checkpointBytes({ "session.jsonl": `${JSON.stringify({ prompt })}\n` }, commit);
    const transcript = `${url}/executions/${execution_id}/checkpoint`;
    equal((await fetch(transcript, { method: "PUT", headers: { ...headers, authorization: `Bearer ${token}` }, body: bytes })).status, 200);
    if (takeover && source) {
      await tick(url, 2);
      const replacement = await register(url, connections);
      const [next] = take(await replacement.api.leases.post(bid)).leases;
      ok(next && next.job.id === job.id && next.execution_id !== execution_id);
      ok(next.publishing && "execution_id" in next.publishing && next.publishing.execution_id === execution_id);
      equal(next.resume?.execution_id, grant.resume?.execution_id);
      const lease = { "lease-id": next.lease_id, authorization: `Bearer ${replacement.token}` };
      for (const file of [source, { path: transcript, bytes }]) {
        const response = await fetch(file.path, { headers: lease });
        equal(response.status, 200, "continuation takeover checkpoint");
        deepStrictEqual(new Uint8Array(await response.arrayBuffer()), file.bytes);
      }
      const stale = await fetch(source.path, { headers: { ...headers, authorization: `Bearer ${token}` } });
      equal(stale.status, 409, "revoked checkpoint access");
      return;
    }
    source = { path: transcript, bytes };
    const question = { id: brand<QuestionId>(prompt), text: prompt, execution_id, commit };
    take(await route.result.put({ ...common, reason: "input_required", summary: prompt, job: job.id, question }, { headers }));
    const [open] = take(await admin.questions.get()).questions;
    ok(open && open.job_id === job.id && open.text === prompt);
    issued(open.id);
    const answer = { text: "answer", key: crypto.randomUUID() };
    const commentsRoute = admin.jobs({ id: job.id }).comments;
    const reply = take(await commentsRoute.post(answer));
    const child = take(await admin.jobs({ id: reply.id }).get()).job;
    const replyId = child.reply_id;
    ok(replyId);
    issued(replyId);
    issued(reply.id);
    equal(take(await commentsRoute.post(answer)).id, reply.id);
    equal(take(await commentsRoute.post(answer)).id, reply.id);
    refusedReuse((await commentsRoute.post({ ...answer, text: "changed" })).status);
    refusedReuse((await admin.jobs.post({ ...spec, key: answer.key })).status);
    equal((await admin.jobs({ id: job.id }).comments.post({ text: "second" })).status, 409);
    const comments = take(await admin.jobs({ id: job.id }).comments.get()).comments;
    deepStrictEqual(
      comments.map((c) => [c.author, c.text]),
      [
        ["agent", prompt],
        ["admin", "answer"],
      ],
    );
    equal(take(await admin.questions.get()).questions.length, 0);
    equal(comments[1]?.id, replyId);
    deepStrictEqual(child.required_tags.agents, ["pi"], "continuation agent restriction");
    const claude = await register(url, connections);
    deepStrictEqual(
      take(await claude.api.leases.post({ ...bid, tags: { ...tags, agents: ["claude"] } })).leases,
      [],
      "incompatible worker claimed continuation",
    );
    grant = await claim(reply.id);
    const invalid = await api.executions({ execution_id: grant.execution_id })["agent-session"].put(
      {
        agent: "claude",
        agent_session_id: session,
        workspace: { driver: "jj", path: "/w", branch: "b", repoPath: "/m", baseSha: commit, baseRef: "main" },
      },
      { headers: { "lease-id": grant.lease_id } },
    );
    equal(invalid.status, 400, "wrong harness started continuation");
    equal(take(await admin.jobs({ id: reply.id }).get()).job.status, "leased");
    deepStrictEqual(grant.resume?.question, question);
    equal(grant.resume?.reply.text, "answer");
    equal(grant.resume?.agent_session_id, session);
    await tick(url);
    const readHeaders = { "lease-id": grant.lease_id, authorization: `Bearer ${token}` };
    const read = await fetch(transcript, { headers: readHeaders });
    equal(read.status, 200);
    deepStrictEqual(new Uint8Array(await read.arrayBuffer()), bytes);
    equal(take(await admin.jobs({ id: reply.id }).get()).executions[0]?.lease.expires_at, grant.expires_at + 1000);
    const denied = await fetch(`${url}/executions/${grant.execution_id}/checkpoint`, { headers: readHeaders });
    equal(denied.status, 409);
    if (prompt === "follow-up?") {
      take(
        await api
          .executions({ execution_id: grant.execution_id })
          .result.put({ ...common, job: grant.job.id, reason: "failed", summary: "failed" }, { headers: { "lease-id": grant.lease_id } }),
      );
      const request = { key: crypto.randomUUID() };
      const resume = admin.comments({ id: replyId }).jobs;
      refusedReuse((await resume.post({ key: answer.key })).status);
      const again = take(await resume.post(request));
      equal(take(await resume.post(request)).id, again.id);
      equal(take(await resume.post(request)).id, again.id);
      issued(again.id);
      equal((await claim(again.id)).resume?.execution_id, execution_id);
      equal((await admin.comments({ id: replyId }).jobs.post({})).status, 409);
    }
  }
}

const scenarios = {
  "explicit-claude": (url, _dir, sockets) => agentChoice(url, sockets, ["claude"]),
  "explicit-pi": (url, _dir, sockets) => agentChoice(url, sockets, ["pi"]),
  "either-agent": (url, _dir, sockets) => agentChoice(url, sockets, ["claude", "pi"]),
  "admin-archive-access": (url, _dir, sockets) => adminArchiveAccess(url, sockets),
  neutral: (url, dir, sockets) => fleet(url, dir, sockets, "neutral"),
  heavy: (url, dir, sockets) => fleet(url, dir, sockets, "heavy"),
  light: (url, dir, sockets) => fleet(url, dir, sockets, "light"),
  registry,
  "request-identity": requestIdentity,
  "invalid-keys": (url, _dir, sockets) => invalidKeys(url, sockets),
  "invalid-pages": invalidPages,
  "job-pages": (url) => listPages(url, "jobs"),
  "worker-pages": (url) => listPages(url, "workers"),
  "question-and-comment-pages": (url, _dir, sockets) => questionPages(url, sockets),
  dialogue: (url, _dir, sockets) => dialogue(url, sockets),
  "continuation-takeover": (url, _dir, sockets) => dialogue(url, sockets, true),
  "missing-push-completed": (url, _dir, sockets) => missingPush(url, sockets, false),
  "invented-pr": (url, _dir, sockets) => inventedPR(url, sockets),
  "unchanged-target": (url, _dir, sockets) => unchangedTarget(url, sockets),
  "missing-push-question": (url, _dir, sockets) => missingPush(url, sockets, true),
  acquisition: (url, _dir, sockets) => acquisition(url, sockets),
  disconnected: (url, _dir, sockets) => disconnectedClaim(url, sockets),
  connection: (url, _dir, sockets) => connection(url, sockets),
  notifications: (url, _dir, sockets) => notifications(url, sockets),
  "publication-stages": (url, _dir, sockets) => stagedPublication(url, sockets),
  "checkpoint-replay": (url, _dir, sockets) => checkpointReplay(url, sockets),
  "unverified-settlement": (url, _dir, sockets) => unverifiedSettlement(url, sockets),
  "foreign-claim": (url, _dir, sockets) => foreignClaim(url, sockets),
  "start-conflicts": (url, _dir, sockets) => reportConflicts(url, sockets, "start"),
  "failed-fields": (url, _dir, sockets) => reportConflicts(url, sockets, "failed"),
  "cancelled-fields": (url, _dir, sockets) => reportConflicts(url, sockets, "cancelled"),
  "queue-notifications": (url, _dir, sockets) => queueNotifications(url, sockets),
  "reply-pr": (url, _dir, sockets) => replyPR(url, sockets),
  "open-pr": (url, _dir, sockets) => openPR(url, sockets),
} satisfies Record<string, Parameters<typeof withControl>[0]>;

const baseline = new Set<string>();
for (const [name, exercise] of Object.entries(scenarios)) {
  try {
    await withControl(exercise);
    baseline.add(name);
    console.log(`PASS ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`FAIL ${name}`, error);
  }
}

for (const [mode, scenario, message, actual] of [
  ["notify-throttle", "notifications", "holder notifications", undefined],
  ["continuation-tags", "dialogue", "continuation agent restriction", undefined],
  ["checkpoint-access", "continuation-takeover", "revoked checkpoint access", 200],
  ["heavy-blocking", "neutral", "dispatch neutral", undefined],
  ["expiry", "acquisition", "lease expiry at equality", 200],
  ["fence", "acquisition", "reassigned lease finish fence", 200],
  ["not-connected", "disconnected", "disconnected claim", 200],
  ["publication-verification", "missing-push-completed", "finish without branch_pushed", 200],
  ["pr-exclusivity", "registry", "target PR exclusivity", 201],
] as const) {
  try {
    ok(baseline.has(scenario), `${scenario} baseline failed; cannot establish a mutant kill`);
    await rejects(
      withControl(
        async (url, dir, sockets) => {
          equal((await fetch(`${url}/mutant/${mode}`, { method: "POST" })).status, 200, `activate ${mode}`);
          await scenarios[scenario](url, dir, sockets);
        },
        join(import.meta.dir, "control-mutant.ts"),
      ),
      { code: "ERR_ASSERTION", message: new RegExp(`^${message}\\b`, "u"), ...(actual === undefined ? {} : { actual }) },
    );
    console.log(`PASS detected nirvanad ${mode} mutant`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`FAIL nirvanad ${mode} mutant`, error);
  }
}
