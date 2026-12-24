import { treaty } from "@elysiajs/eden";
import type { AgentSessionId, CommitId } from "../src/features/contract";
import type { App } from "../src/worker.ts";
import { archive, brand } from "./helpers.ts";

// The happy path against a deployment: a worker connects, claims a job, reports it to its end and stores its checkpoint.
// `bun run deploy` lets a version receive traffic only after this has passed against the smoke deployment.

// Bun's WebSocket takes headers; the browser's type hides that.
const BunSocket = WebSocket as object as new (url: string, options: { headers: { [k: string]: string } }) => WebSocket;

export async function smoke(url: string, adminToken: string): Promise<void> {
  // A value of its own, so that this run cannot claim what an earlier one that failed has left in the queue.
  const os = `smoke-${crypto.randomUUID()}`;
  const tags = { os, arch: "smoke", agents: ["smoke"], type: "host" as const };
  const client = (token: string) => treaty<App>(url, { headers: { authorization: `Bearer ${token}` }, parseDate: false });
  const ok = <T>(what: string, r: { data: T | null; error: { status: number | string; value: object | string } | null }): T => {
    if (r.error || r.data === null) throw new Error(`${what} was answered ${r.error?.status}: ${JSON.stringify(r.error?.value)}`);
    return r.data;
  };
  const admin = client(adminToken);
  const { token } = ok("add a worker", await admin.workers.post({ host: "smoke" }));
  const query = new URLSearchParams({ version: "smoke", tags: JSON.stringify(tags), capacity: "1" });
  const socket = new BunSocket(`${url.replace(/^http/u, "ws")}/socket?${query}`, { headers: { authorization: `Bearer ${token}` } });
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("the socket did not open"));
  });
  try {
    const worker = client(token);
    const job = { title: "smoke", prompt: "smoke", repo: "smoke", base_ref: "main", required_tags: { os: [os] } };
    const { id } = ok("create a job", await admin.jobs.post(job));
    const claim = { tags, capacity: 1, slots: 1, execution_ids: [] };
    const grant = ok("lease_acquire", await worker.leases.post(claim)).leases.find((l) => l.job.id === id);
    if (!grant) throw new Error("the job was not claimed");
    const execution = worker.executions({ execution_id: grant.execution_id });
    const headers = { "lease-id": grant.lease_id };
    const workspace = {
      driver: "smoke",
      path: "/",
      branch: "smoke",
      repoPath: "/",
      baseSha: brand<CommitId>("0".repeat(40)),
      baseRef: "main",
    };
    ok(
      "job_started",
      await execution["agent-session"].put({ agent: "smoke", agent_session_id: brand<AgentSessionId>("smoke"), workspace }, { headers }),
    );
    ok("lease_renew", await worker.leases({ lease_id: grant.lease_id }).patch());
    ok("job_publishing", await execution.publishing.put({}, { headers }));
    const uploaded = await fetch(`${url}/executions/${grant.execution_id}/checkpoint`, {
      method: "PUT",
      headers: { ...headers, authorization: `Bearer ${token}` },
      body: await archive({ smoke: "smoke\n" }),
    });
    if (!uploaded.ok) throw new Error(`checkpoint_upload was answered ${uploaded.status}`);
    const usage = { input_tokens: 0, output_tokens: 0 };
    const result = {
      agent: "smoke",
      agent_session_id: brand<AgentSessionId>("smoke"),
      job: id,
      reason: "completed" as const,
      summary: "smoke",
      usage,
    };
    ok("job_finished", await execution.result.put(result, { headers }));
    const { status } = ok("get the job", await admin.jobs({ id }).get()).job;
    if (status !== "completed") throw new Error(`the job is ${status}`);
    const transcript = await fetch(`${url}/jobs/${id}/transcript`, { headers: { authorization: `Bearer ${adminToken}` } });
    const text = (await Bun.zstdDecompress(await transcript.arrayBuffer())).toString();
    if (text !== '{"nirvana_file":"smoke"}\nsmoke\n') throw new Error("the transcript is not the one that was uploaded");
  } finally {
    socket.close();
  }
}

if (import.meta.main) {
  const { NIRVANA_SMOKE_URL: url, NIRVANA_SMOKE_ADMIN_TOKEN: token } = process.env;
  if (!url || !token) throw new Error("NIRVANA_SMOKE_URL and NIRVANA_SMOKE_ADMIN_TOKEN are required");
  await smoke(url, token);
  console.log(`smoke test passed against ${url}`);
}
