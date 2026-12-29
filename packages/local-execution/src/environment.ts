import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { identifyLeader, LAUNCH_OPTIONS, launch, type ProcessIdentity, release, stopIdentified, stopMarked } from "@nirvana/juggler";
import { executionId } from "@nirvana/wire";
import type { ExecutionId, RepositoryUrl, WorkspaceMeta } from "@nirvana/wire";
import {
  ABORT_LINE,
  type ExecutionEnvironment,
  type JobRun,
  openingLines,
  type PublishingRun,
  readAgentEvents,
  runRef,
  type RunRef,
  snapshotRef,
} from "@nirvana/worker";
import { executionFolder, fileContent, replaceFile } from "./lib/files.ts";
import { changedFiles, type Mirror, mirrorPath, NEVER } from "./lib/git.ts";
import {
  bundleBranch,
  compareWithBase,
  createWorkspace,
  destroyWorkspace,
  resetWorkspace,
  snapshotWorkspace,
  workspaceFacts,
} from "./workspace.ts";

const ABORT_GRACE_MS = 2000;

export interface LocalSettings {
  readonly dataDir: string;
  readonly driver: WorkspaceMeta["driver"];
  readonly agentBin: string;
}

/** What is known of a workspace after a restart. */
interface Place {
  readonly repo: RepositoryUrl;
  readonly workspace: WorkspaceMeta;
}

interface Run {
  readonly request: JobRun | PublishingRun;
  child: Bun.Subprocess<"pipe", "pipe", "inherit"> | null;
}

/** A name says whose run it is, so that it can be stopped by nothing but that. */
function partsOf(ref: RunRef): { readonly execution: ExecutionId; readonly role: string; readonly id: string } {
  const [execution = "", role = "", id = ""] = ref.split("/");
  return { execution: executionId(execution), role, id };
}

async function send({ child }: Run, line: string): Promise<void> {
  try {
    await child?.stdin.write(line);
    await child?.stdin.flush();
  } catch (error) {
    // An agent that has ended does not read. Its exit says so.
    console.warn("The agent does not read:", error instanceof Error ? error.message : error);
  }
}

/** Runs agents as processes of this machine, in workspaces on its disk. */
export function localEnvironment({ dataDir, driver, agentBin }: LocalSettings): ExecutionEnvironment {
  // On Linux, every child of this process would then be killed with it, the guard of an agent too (packages/juggler).
  if (process.env.BUN_FEATURE_FLAG_NO_ORPHANS) throw new Error("agents cannot run with BUN_FEATURE_FLAG_NO_ORPHANS or bun --no-orphans");
  const runs = new Map<RunRef, Run>();
  const inFolder = (execution: ExecutionId, ...names: readonly string[]) => join(executionFolder(dataDir, execution), ...names);
  const sessionsOf = (execution: ExecutionId, role: string) => inFolder(execution, "sessions", role);
  const identityFile = (ref: RunRef) => inFolder(partsOf(ref).execution, "runs", `${partsOf(ref).id}.json`);
  const mirrorOf = (execution: ExecutionId, repo: RepositoryUrl): Mirror => ({ dataDir, repo, execution, signal: NEVER });

  function findPlace(execution: ExecutionId): Place | null {
    const file = inFolder(execution, "workspace.json");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : null;
  }
  function placeOf(execution: ExecutionId): { readonly mirror: Mirror; readonly workspace: WorkspaceMeta } {
    const place = findPlace(execution);
    if (!place) throw new Error("the execution has no workspace");
    return { mirror: mirrorOf(execution, place.repo), workspace: place.workspace };
  }

  async function destroy(execution: ExecutionId): Promise<void> {
    const place = findPlace(execution);
    if (place) await destroyWorkspace(mirrorOf(execution, place.repo), place.workspace);
    for (const name of ["sessions", "runs", "work.bundle", "workspace.json"])
      rmSync(inFolder(execution, name), { recursive: true, force: true });
  }

  /** Starts the process, which is on record before anything of it runs. */
  function start(ref: RunRef, run: Run): ReadableStream<Uint8Array> {
    const { execution, role } = partsOf(ref);
    const { path } = placeOf(execution).workspace;
    const sessionDir = sessionsOf(execution, role);
    mkdirSync(sessionDir, { recursive: true });
    const env = { ...process.env, NIRVANA_EXECUTION_ID: execution };
    const launched = launch({ command: [agentBin], cwd: path, path: process.env.PATH });
    const child = Bun.spawn(launched, { ...LAUNCH_OPTIONS, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    run.child = child;
    const identity = identifyLeader(child.pid);
    if (!identity) {
      // A restarted worker could not find it, so nothing of it may run.
      child.kill();
      throw new Error("the process of the agent has ended before it could be recorded");
    }
    replaceFile(identityFile(ref), JSON.stringify(identity));
    release(child);
    const lines = openingLines(run.request, path, sessionDir);
    // Nothing waits for this: an agent that lives and does not read blocks it, until it is found to hang and is stopped.
    void (async () => {
      for (const line of lines) await send(run, line);
    })();
    return child.stdout;
  }

  return {
    async prepare({ execution, repo, base, baseRef, branch }) {
      await destroy(execution);
      const mirror = mirrorOf(execution, repo);
      const path = inFolder(execution, "workspace");
      const workspace: WorkspaceMeta = { driver, path, branch, repoPath: mirrorPath(mirror), baseSha: base, baseRef };
      // First, so that what there is of it can be removed.
      const place: Place = { repo, workspace };
      replaceFile(inFolder(execution, "workspace.json"), JSON.stringify(place));
      await createWorkspace(mirror, workspace);
      return workspace;
    },
    async restoreSession(execution, files) {
      for await (const { path, parts } of files) {
        const file = join(sessionsOf(execution, "job"), path);
        await mkdir(dirname(file), { recursive: true });
        // Fails when the file is there, such as under a name that this file system takes for the same.
        await using target = await open(file, "wx");
        for await (const chunk of parts) await target.appendFile(chunk);
      }
    },

    async reserve(request) {
      if (!Bun.which(agentBin)) throw new Error(`the agent cannot be started: ${agentBin} is not a program`);
      const ref = runRef(`${request.execution}/${request.role}/${randomUUID()}`);
      runs.set(ref, { request, child: null });
      return ref;
    },
    async *begin(ref) {
      const run = runs.get(ref);
      if (!run || run.child) throw new Error("the run is not reserved");
      yield* readAgentEvents(start(ref, run));
    },
    async lastWrite(ref) {
      const { execution, role } = partsOf(ref);
      let last = 0;
      for await (const path of new Bun.Glob("**/*").scan({ cwd: sessionsOf(execution, role), dot: true, absolute: true })) {
        last = Math.max(last, statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0);
      }
      return last;
    },
    async abort(ref) {
      const run = runs.get(ref);
      if (!run?.child) return;
      void send(run, ABORT_LINE);
      const deadline = Promise.withResolvers<null>();
      const timer = setTimeout(() => deadline.resolve(null), ABORT_GRACE_MS);
      try {
        await Promise.race([run.child.exited, deadline.promise]);
      } finally {
        clearTimeout(timer);
      }
    },
    async stop(ref) {
      const child = runs.get(ref)?.child;
      const file = identityFile(ref);
      if (child) {
        child.kill();
        await child.exited;
      } else if (existsSync(file)) {
        const identity: ProcessIdentity | null = JSON.parse(readFileSync(file, "utf8"));
        if (identity) await stopIdentified(identity);
      }
      await stopMarked("NIRVANA_EXECUTION_ID", partsOf(ref).execution);
      rmSync(file, { force: true });
      runs.delete(ref);
    },

    async snapshot(execution) {
      const { mirror, workspace } = placeOf(execution);
      const snapshot = await snapshotWorkspace(mirror, workspace);
      return { ref: snapshotRef(snapshot), facts: await workspaceFacts(mirror, workspace, snapshot) };
    },
    async facts(execution) {
      const { mirror, workspace } = placeOf(execution);
      return workspaceFacts(mirror, workspace, null);
    },
    async compare(execution, snapshot) {
      const { mirror, workspace } = placeOf(execution);
      return compareWithBase(mirror, workspace, snapshot);
    },
    async inspect(execution, baseline) {
      const { mirror, workspace } = placeOf(execution);
      const facts = await workspaceFacts(mirror, workspace, null);
      return { ...facts, deletedSinceSnapshot: await changedFiles(mirror, "deleted", baseline, facts.head?.commit ?? workspace.baseSha) };
    },
    async reset(execution, baseline) {
      const { mirror, workspace } = placeOf(execution);
      await resetWorkspace(mirror, workspace, workspace.baseSha, baseline);
    },
    async checkout(execution, commit) {
      const { mirror, workspace } = placeOf(execution);
      await resetWorkspace(mirror, workspace, commit, null);
    },

    // The folder of the job agent holds the one session that it has.
    async transcript(execution) {
      const folder = sessionsOf(execution, "job");
      if (!existsSync(folder)) return [];
      const paths = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: folder, dot: true }));
      return paths.map((path) => ({ path: path.replaceAll("\\", "/"), content: fileContent(join(folder, path)) }));
    },
    async exportWork(execution, base, head) {
      const { mirror, workspace } = placeOf(execution);
      const file = inFolder(execution, "work.bundle");
      await bundleBranch(mirror, workspace, base, head, file);
      return fileContent(file);
    },
    destroy,
  };
}
