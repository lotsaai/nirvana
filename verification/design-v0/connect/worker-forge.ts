import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const action = process.argv[3];
appendFileSync(join(homedir(), "forge-calls"), `${action}\n`);
if (action === "create" && existsSync(join(homedir(), "block-pr"))) process.exit(69);
// The forge entrypoint runs on import; a static import would execute it before the fault is applied.
await import("./fake-gt.ts");
