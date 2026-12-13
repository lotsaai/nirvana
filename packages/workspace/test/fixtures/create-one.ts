// Child process for the cross-process hub tests: bun create-one.ts <root> <repo> <taskId> [lockStaleMs initHoldMs]
import { createJjDriver } from "../../src/index.ts";

const [root, repo, taskId, stale, hold] = process.argv.slice(2) as [string, string, string, string?, string?];
const ws = await createJjDriver({
  root,
  ...(stale ? { lockStaleMs: Number(stale) } : {}),
  ...(hold ? { beforeHubInit: () => Bun.sleep(Number(hold)) } : {}),
}).create({ taskId, repoPath: repo, baseRef: "main" });
console.log(JSON.stringify(ws));
