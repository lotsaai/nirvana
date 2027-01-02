import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { nativeFiles, SDK_ENV } from "@nirvana/agents/native";
import { identifyLeader, LAUNCH_OPTIONS, launch, release, requestStop, stopIdentified, stopMarked } from "@nirvana/juggler";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { compile, parseAs, refTo } from "@nirvana/wire";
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
import { defaultDriver, jjUnsupportedReason, probeTools, safeEnv, type ToolVersions } from "@nirvana/workspace";
import { executionFolder, fileContent, removeTree, replaceFile } from "./lib/files.ts";
import { changedFiles, type Mirror, mirrorPath, NEVER } from "./lib/git.ts";
import { forgetProcess, localRunRef, type LocalRunRef, recordedProcess, rememberProcess } from "./processes.ts";
import { nativeSession, stagedFiles } from "./sdk-sessions.ts";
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
const SDK_CHILD = join(import.meta.dir, "sdk-child.ts");

export interface LocalSettings {
  readonly dataDir: string;
  readonly driver?: WorkspaceMeta["driver"] | "auto";
  readonly tools?: ToolVersions;
  readonly agentBin?: string;
}

/** What is known of a workspace after a restart. */
interface Place {
  readonly repo: RepositoryUrl;
  readonly workspace: WorkspaceMeta;
}

const placeRule = compile<Place>({
  type: "object",
  additionalProperties: false,
  required: ["repo", "workspace"],
  properties: { repo: refTo("NonEmptyString"), workspace: refTo("WorkspaceMeta") },
});

interface Run {
  readonly request: JobRun | PublishingRun;
  child: Bun.Subprocess<"pipe", "pipe", "inherit"> | null;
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
export function localEnvironment(client: Database, { dataDir, driver = "auto", tools, agentBin }: LocalSettings): ExecutionEnvironment {
  // On Linux, every child of this process would then be killed with it, the guard of an agent too (packages/juggler).
  if (process.env.BUN_FEATURE_FLAG_NO_ORPHANS) throw new Error("agents cannot run with BUN_FEATURE_FLAG_NO_ORPHANS or bun --no-orphans");
  const db = drizzle(client);
  const runs = new Map<RunRef, Run>();
  const inFolder = (execution: ExecutionId, ...names: readonly string[]) => join(executionFolder(dataDir, execution), ...names);
  const sessionsOf = (execution: ExecutionId, role: string) => inFolder(execution, "sessions", role);
  const mirrorOf = (execution: ExecutionId, repo: RepositoryUrl): Mirror => ({ dataDir, repo, execution, signal: NEVER });
  let versions = tools === undefined ? undefined : Promise.resolve(tools);
  const installedTools = () => (versions ??= probeTools());

  function findPlace(execution: ExecutionId): Place | null {
    const file = inFolder(execution, "workspace.json");
    if (!existsSync(file)) return null;
    const place = parseAs("workspace record", placeRule, readFileSync(file, "utf8"));
    if (
      place.workspace.path !== inFolder(execution, "workspace") ||
      place.workspace.repoPath !== mirrorPath(mirrorOf(execution, place.repo))
    ) {
      throw new Error("workspace record does not belong to this execution and repository");
    }
    return place;
  }
  function placeOf(execution: ExecutionId): { readonly mirror: Mirror; readonly workspace: WorkspaceMeta } {
    const place = findPlace(execution);
    if (!place) throw new Error("the execution has no workspace");
    return { mirror: mirrorOf(execution, place.repo), workspace: place.workspace };
  }

  async function destroy(execution: ExecutionId): Promise<void> {
    const place = findPlace(execution);
    if (place) await destroyWorkspace(mirrorOf(execution, place.repo), place.workspace);
    for (const name of ["sessions", "runs", "work.bundle", "workspace.json"]) removeTree(inFolder(execution, name));
  }

  /** Starts the process, which is on record before anything of it runs. */
  function start(parts: LocalRunRef, run: Run): ReadableStream<Uint8Array> {
    const { execution, role } = parts;
    const { workspace } = placeOf(execution);
    const { path } = workspace;
    const sessionDir = sessionsOf(execution, role);
    const input = openingLines(run.request, path, sessionDir).join("");
    mkdirSync(sessionDir, { recursive: true });
    const marker = { NIRVANA_EXECUTION_ID: execution };
    const env = agentBin === undefined ? safeEnv(marker) : { ...process.env, ...marker };
    if (agentBin === undefined) {
      const { agent } = run.request;
      if (agent !== "claude" && agent !== "pi") throw new Error(`unrecognized harness: ${agent}`);
      for (const name of SDK_ENV[agent]) {
        const value = process.env[name];
        if (value !== undefined) env[name] = value;
      }
    }
    const command =
      agentBin === undefined
        ? [
            process.execPath,
            "--no-env-file",
            "--no-install",
            SDK_CHILD,
            JSON.stringify(workspace),
            run.request.steer === undefined ? "run" : "steer",
          ]
        : [agentBin];
    // Start Bun outside the workspace so a repository's bunfig cannot preload code into the SDK child.
    const launched = launch({ command, cwd: agentBin === undefined ? import.meta.dir : path, path: env.PATH });
    const child = Bun.spawn(launched, { ...LAUNCH_OPTIONS, env, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    run.child = child;
    const identity = identifyLeader(child.pid);
    if (!identity) {
      // A restarted worker could not find it, so nothing of it may run.
      requestStop(child);
      throw new Error("the process of the agent has ended before it could be recorded");
    }
    try {
      rememberProcess(db, parts, identity);
    } catch (error) {
      // The guard has not been released, so it has not started the harness.
      requestStop(child);
      throw error;
    }
    release(child);
    // Nothing waits for this: an agent that lives and does not read blocks it, until it is found to hang and is stopped.
    void send(run, input);
    return child.stdout;
  }

  return {
    async prepare({ execution, repo, base, baseRef, branch }) {
      await destroy(execution);
      const mirror = mirrorOf(execution, repo);
      const path = inFolder(execution, "workspace");
      const repoPath = mirrorPath(mirror);
      const chosen = driver === "worktree" ? driver : await defaultDriver(repoPath, installedTools);
      if (driver === "jj" && chosen !== "jj") {
        const reason = jjUnsupportedReason(await installedTools()) ?? "jj requires a bare SHA-1 mirror with file-based refs";
        throw new Error(`jj driver requested but unavailable: ${reason}`);
      }
      const workspace: WorkspaceMeta = { driver: chosen, path, branch, repoPath, baseSha: base, baseRef };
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
      if (agentBin !== undefined && !Bun.which(agentBin)) throw new Error(`the agent cannot be started: ${agentBin} is not a program`);
      const ref = runRef(`${request.execution}/${request.role}/${randomUUID()}`);
      runs.set(ref, { request, child: null });
      return ref;
    },
    async *begin(ref) {
      const parts = localRunRef(ref);
      const run = runs.get(ref);
      if (!run || run.child) throw new Error("the run is not reserved");
      yield* readAgentEvents(start(parts, run));
    },
    async lastWrite(ref) {
      const { execution, role } = localRunRef(ref);
      const staged = sessionsOf(execution, role);
      const native = agentBin === undefined ? nativeSession(staged) : null;
      const directory = native?.directory ?? staged;
      const paths = native ? nativeFiles(native) : agentBin === undefined ? [] : stagedFiles(staged);
      let last = agentBin === undefined ? (statSync(`${staged}.output`, { throwIfNoEntry: false })?.mtimeMs ?? 0) : 0;
      for await (const path of paths) {
        last = Math.max(last, statSync(join(directory, path), { throwIfNoEntry: false })?.mtimeMs ?? 0);
      }
      return last;
    },
    async abort(ref) {
      localRunRef(ref);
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
      const parts = localRunRef(ref);
      const child = runs.get(ref)?.child;
      if (child) {
        requestStop(child);
        await child.exited;
      } else {
        const identity = recordedProcess(db, dataDir, parts);
        if (identity) await stopIdentified(identity);
      }
      await stopMarked("NIRVANA_EXECUTION_ID", parts.execution);
      forgetProcess(db, dataDir, parts);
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

    async transcript(execution) {
      const staged = sessionsOf(execution, "job");
      if (agentBin !== undefined) {
        const paths = await Array.fromAsync(stagedFiles(staged));
        return paths.map((path) => ({ path: path.replaceAll("\\", "/"), content: fileContent(join(staged, path)) }));
      }
      const native = nativeSession(staged);
      const paths = native ? await Array.fromAsync(nativeFiles(native)) : [];
      return native ? paths.map((path) => ({ path: path.replaceAll("\\", "/"), content: fileContent(join(native.directory, path)) })) : [];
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
