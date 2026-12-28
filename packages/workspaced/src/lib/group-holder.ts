// Leads the process group of a program, and stays in it when the program has ended. As long as it is there, the group can
// be told by its leader, and no other group gets its id. See held-program.ts, which starts it.
import { closeSync, readSync, writeSync } from "node:fs";
import type { ProgramExit } from "./held-program.ts";

const [STDIN, STDOUT, REPORT] = [0, 1, 3];

function report(exit: ProgramExit): void {
  try {
    writeSync(REPORT, JSON.stringify(exit));
  } catch {
    // Who has started this has ended. The group waits for its successor.
  }
  closeSync(REPORT);
}

// Only SIGKILL ends it, so that the rest of the group has gone before. The program gets the signals too.
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, () => {});

// Nothing is started before its group is on record. The one byte is not for the program, and what follows it is.
if (readSync(STDIN, Buffer.alloc(1)) === 0) process.exit();
const [cwd = "", ...command] = process.argv.slice(2);
try {
  const program = Bun.spawn(command, { cwd, stdio: ["inherit", "inherit", "inherit"] });
  // Otherwise a write to a program that has ended would wait for a reader.
  closeSync(STDIN);
  closeSync(STDOUT);
  await program.exited;
  report({ code: program.exitCode, signal: program.signalCode, error: null });
} catch (error) {
  report({ code: null, signal: null, error: error instanceof Error ? error.message : String(error) });
}
setInterval(() => {}, 2 ** 30);
