import { stat } from "node:fs/promises";
import { join } from "node:path";
import { assertTaskId } from "@nirvana/workspace";
import { workerDbPath, type WorkerLocation } from "./config.ts";
import { openWorkerDb } from "./db.ts";
import { leaderStatus, readChildIdentity } from "./identity.ts";
import { liveGroupMembers, markedMembers } from "./quiesce.ts";
import { isFinal, createSessionStore, type SessionRow } from "./store.ts";
import { workspaceOf } from "./supervisor.ts";
import { createWorkspaceManager, type WorkspaceManager } from "./workspaces.ts";

/**
 * Pids of every process of the session that may still be alive, looked up without signalling anything: the stored
 * group, the child identity published in the session dir (the row may not have recorded it yet; a pid whose start
 * time differs was reused and is not the child, nor is its group ours), and anything carrying the session marker
 * (tool commands that left the group).
 */
function liveSessionProcesses(row: SessionRow): number[] {
  const pids = new Set<number>();
  if (row.pgid !== null) for (const p of liveGroupMembers(row.pgid)) pids.add(p);
  const child = readChildIdentity(row.dir);
  if (child) {
    const status = leaderStatus({ pid: child.pid, pidStart: child.pid_start });
    if (status === "alive") pids.add(child.pid);
    if (status !== "reused") for (const p of liveGroupMembers(child.pgid)) pids.add(p);
  }
  for (const p of markedMembers(row.id)) pids.add(p);
  return [...pids].sort((a, b) => a - b);
}

/**
 * `workspaced cleanup <task-id>`: remove the workspace of one task whose local session is final (`closed` or
 * `interrupted`). Everything else is `WorkspaceManager.cleanup`: group check, checkpoint, allowlisted build output,
 * strict destroy, after a read-only check that no process of the session is alive. The `agent/<task-id>` branch stays in the mirror (it is the task's output). Safe to repeat: a
 * workspace that is already gone is a no-op. Throws an Error with a message fit for the operator on every refusal.
 * Returns the removed workspace's path, or null when the session never had a workspace.
 */
export async function cleanupTask(
  config: WorkerLocation,
  taskId: string,
  workspaces: Pick<WorkspaceManager, "cleanup"> = createWorkspaceManager(config),
): Promise<string | null> {
  const dbPath = workerDbPath(config);
  if (!(await Bun.file(dbPath).exists()))
    throw new Error(`no worker database at ${dbPath}: check NIRVANA_WORKER_NAME (default: the host name) and XDG_DATA_HOME`);
  const { sqlite, db } = openWorkerDb(dbPath, { migrate: false });
  try {
    const rows = createSessionStore(db).forTask(taskId);
    if (rows.length === 0) throw new Error(`task ${taskId} has no session on this worker`);
    const live = rows.filter((r) => !isFinal(r.state));
    if (live.length > 0) {
      throw new Error(
        `refusing to clean up task ${taskId}: its session is ${live.map((r) => r.state).join(", ")} (cleanup needs closed or interrupted); workspace left alone`,
      );
    }
    for (const row of rows) {
      const alive = liveSessionProcesses(row);
      if (alive.length > 0) {
        throw new Error(
          `refusing to clean up task ${taskId}: the session still has live processes (pids ${alive.join(", ")}); workspace left alone`,
        );
      }
    }
    let removed: string | null = null;
    for (const row of rows) {
      const workspace = workspaceOf(row.workspace);
      if (!workspace) {
        assertTaskId(taskId);
        const path = join(config.worktreesDir, taskId);
        if (
          await stat(path).then(
            () => true,
            () => false,
          )
        ) {
          throw new Error(
            `task ${taskId}: ${path} exists without a saved handle (the daemon stopped between creating the workspace and recording it); it needs recovery, left alone`,
          );
        }
        continue;
      }
      await workspaces.cleanup({ state: row.state, workspace, pgid: row.pgid });
      removed = workspace.path;
    }
    return removed;
  } finally {
    sqlite.close();
  }
}
