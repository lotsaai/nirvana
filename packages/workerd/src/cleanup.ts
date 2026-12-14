import { existsSync } from "node:fs";
import { workerDbPath, workerDir, type WorkerdConfig } from "./config.ts";
import { openWorkerDb } from "./db.ts";
import { isFinal, createSessionStore } from "./store.ts";
import { workspaceOf } from "./supervisor.ts";
import { createWorkspaceManager, type WorkspaceManager } from "./workspaces.ts";

/**
 * `workerd cleanup <task-id>`: remove the workspace of one task whose local session is final (`closed` or
 * `interrupted`). Everything else is `WorkspaceManager.cleanup`: group check, checkpoint, allowlisted build output,
 * strict destroy. The `agent/<task-id>` branch stays in the mirror (it is the task's output). Safe to repeat: a
 * workspace that is already gone is a no-op. Throws an Error with a message fit for the operator on every refusal.
 * Returns the removed workspace's path, or null when the session never had a workspace.
 */
export async function cleanupTask(
  config: Pick<WorkerdConfig, "dataDir" | "name">,
  taskId: string,
  workspaces: Pick<WorkspaceManager, "cleanup"> = createWorkspaceManager({ dataDir: workerDir(config) }),
): Promise<string | null> {
  const dbPath = workerDbPath(config);
  if (!existsSync(dbPath)) throw new Error(`no worker database at ${dbPath}: check NIRVANA_DATA_DIR and NIRVANA_WORKER_NAME`);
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
    let removed: string | null = null;
    for (const row of rows) {
      const workspace = workspaceOf(row.workspace);
      if (!workspace) continue;
      await workspaces.cleanup({ state: row.state, workspace, pgid: row.pgid });
      removed = workspace.path;
    }
    return removed;
  } finally {
    sqlite.close();
  }
}
