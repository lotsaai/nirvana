// Launches the program it is given, and stays until it is killed.
import { LAUNCH_OPTIONS, launch, release } from "../../src/index.ts";

const command = launch({ command: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH });
const child = Bun.spawn(command, { ...LAUNCH_OPTIONS, stdio: ["ignore", "inherit", "inherit"] });
release(child);
await child.exited;
