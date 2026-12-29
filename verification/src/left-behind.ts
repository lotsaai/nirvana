// A process that an agent leaves behind: it stays until something ends it, or until the harness has gone.
import { announce } from "./process-watch.ts";

await announce(Number(process.argv[2]), "left_behind");
// The agent goes on when it reads this.
console.log("watched");
