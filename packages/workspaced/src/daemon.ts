import { mkdirSync } from "node:fs";
import { createLink } from "./features/control-plane";
import { createExecutions, type ExecutionsOptions } from "./features/executions";
import { openWorkerDb } from "./features/record";
import { workerDbPath, workerDir, type WorkspacedConfig } from "./lib/config.ts";

export type DaemonOptions = Pick<ExecutionsOptions, "credentials" | "log" | "testAgents"> & { config: WorkspacedConfig };

/** The process ends after `stop`. */
export function startDaemon({ config, ...options }: DaemonOptions): { stop: () => Promise<void> } {
  mkdirSync(workerDir(config), { recursive: true, mode: 0o700 });
  const { db } = openWorkerDb(workerDbPath(config));
  const link = createLink({
    config,
    db,
    log: options.log,
    hooks: {
      onGrant: (e) => executions.adopt(e.id),
      onConfirmed: (id, cancelling) => {
        if (cancelling) executions.cancel(id);
      },
      onLost: (id) => executions.lose(id),
    },
  });
  const executions = createExecutions({ config, db, link, ...options });
  executions.recover();
  link.start();
  return {
    async stop() {
      link.stop();
      await executions.stop();
    },
  };
}
