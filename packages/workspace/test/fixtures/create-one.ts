// Child process for the cross-process hub tests: bun create-one.ts <root> <repo> <executionId> [lockStaleMs]
// With an IPC channel it tells when it holds the lock of the hub, and goes on when it is told to.
import { once } from "node:events";
import { createJjDriver } from "../../src/index.ts";
import { brand } from "../helpers.ts";

const [root, repo, executionId, stale] = process.argv.slice(2) as [string, string, string, string?];
const beforeHubInit = async () => {
  const released = once(process, "message");
  process.send?.("holding");
  await released;
  process.disconnect?.();
};
const ws = await createJjDriver({
  root,
  ...(stale ? { lockStaleMs: Number(stale) } : {}),
  ...(process.send ? { beforeHubInit } : {}),
}).create({ executionId: brand(executionId), repoPath: repo, baseRef: "main" });
console.log(JSON.stringify(ws));
