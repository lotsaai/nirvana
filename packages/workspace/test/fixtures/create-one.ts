// Child process for the cross-process hub-init test: bun create-one.ts <root> <repo> <taskId>
import { createJjDriver } from "../../src/index.ts";

const [root, repo, taskId] = process.argv.slice(2) as [string, string, string];
const ws = await createJjDriver({ root }).create({ taskId, repoPath: repo, baseRef: "main" });
console.log(JSON.stringify(ws));
