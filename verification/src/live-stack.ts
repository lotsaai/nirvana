// A real nirvanad and two real workspaced that do jobs, until SIGTERM. mise runs it as the daemon verify-stack.
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  agentConfig,
  type ExecutionScript,
  FakeForge,
  FaultProxy,
  GitRemote,
  HttpClient,
  SCRIPTED_AGENT,
  startNirvanad,
  startWorkspaced,
  VerificationRun,
} from "./index.ts";
import { STACK_FILE, writeStack } from "./live-client.ts";
import { identifyProcesses } from "./process-identity.ts";

const ROOT = join(import.meta.dir, "../..");
process.env.NIRVANAD_BIN ??= join(ROOT, "packages/nirvanad/bin/nirvanad");
process.env.WORKSPACED_BIN ??= join(ROOT, "packages/workspaced/bin/workspaced");
/** The names of docs/design/v0.md for what Node.js calls otherwise. */
const SYSTEMS: Partial<Record<NodeJS.Platform, string>> = { darwin: "macos", win32: "windows" };
const TAGS = { os: SYSTEMS[process.platform] ?? process.platform, arch: process.arch, agents: ["claude"], type: "host" } as const;

/** Every job adds one file, and is published with one commit. */
const SCRIPTS: readonly ExecutionScript[] = [
  {
    role: "job",
    execution: "any",
    runs: [
      {
        steps: [
          { kind: "start_session", session_id: "job", is_saved: true },
          { kind: "write_file", path: "work.txt", content: "work\n" },
        ],
        end: { kind: "emit", event: { type: "result", outcome: "completed", summary: "The work is done" } },
      },
    ],
  },
  {
    role: "publishing",
    execution: "any",
    runs: [
      {
        steps: [
          { kind: "start_session", session_id: "publisher", is_saved: true },
          { kind: "commit", message: "Add the work" },
        ],
        end: { kind: "emit", event: { type: "result", outcome: "completed", summary: "Published" } },
      },
    ],
  },
];

const stopped = Promise.withResolvers<null>();
for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => stopped.resolve(null));

// Undone in reverse, also when the start fails halfway.
const undo = new AsyncDisposableStack();
try {
  // That of a stack that was killed. Nobody may take it for this one.
  rmSync(STACK_FILE, { force: true });
  const run = new VerificationRun(`${process.env.RUN_ID ?? "live"}-${Bun.randomUUIDv7()}`);
  const { evidence } = run;
  const forge = new FakeForge({ headOf: (_repo, branch) => remote.tip(branch), evidence });
  undo.defer(() => forge.stop());
  const proxies: FaultProxy[] = [];
  undo.defer(async () => void (await Promise.all(proxies.map((proxy) => proxy.stop()))));
  // The daemons stop first, while everything that they talk to is still there.
  undo.defer(() => run.cleanup());
  undo.defer(() => rmSync(STACK_FILE, { force: true }));

  const remote = await GitRemote.create(join(run.dir, "origin"));
  await remote.seed({ "README.md": "Seed\n" });
  const admin_token = crypto.randomUUID();
  const { url, process: daemon } = await startNirvanad(run, { adminToken: admin_token });
  const admin = new HttpClient({ url, token: admin_token, evidence, label: "stack" });
  const started: { readonly worker_id: string; readonly driver: string; readonly pid: number }[] = [];
  for (const driver of ["jj", "worktree"] as const) {
    // Both are behind a proxy, so that whichever gets a job, its checkpoint is in the evidence.
    const proxy = await FaultProxy.start({ upstream: url, evidence });
    proxies.push(proxy);
    const { worker_id, token: workerToken } = await admin.call("worker_add", { host: driver });
    const state_dir = join(run.dir, `agent-of-${driver}`);
    const agent = { bin: SCRIPTED_AGENT, config: agentConfig({ state_dir, scripts: SCRIPTS, watch_port: run.watch.port }) };
    const options = { controlUrl: proxy.url, workerToken, tags: TAGS, workspaceDriver: driver, forgeRpcUrl: forge.url, agent };
    const { pid } = await startWorkspaced(run, options, async (worker) => {
      while (!(await admin.call("worker_list", {})).items.some(({ id, active }) => id === worker_id && active)) {
        if (!worker.isRunning) throw new Error(`workspaced (${driver}) has ended before it registered. See ${evidence.dir}`);
        await Bun.sleep(20);
      }
    });
    started.push({ worker_id, driver, pid });
  }
  const [nirvanad] = identifyProcesses([{ pid: daemon.pid }]);
  if (!nirvanad) throw new Error("nirvanad was not identified");
  const workers = identifyProcesses(started);
  const { url: forge_url } = forge;
  writeStack({ run_id: run.id, evidence_dir: evidence.dir, url, admin_token, repo: remote.url, forge_url, nirvanad, workers });
  console.log(`Evidence: ${evidence.dir}`);
  await stopped.promise;
} finally {
  await undo.disposeAsync();
}
process.exit(0);
