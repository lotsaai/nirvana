import { readFileSync } from "node:fs";
import { must } from "../src/lib/must.ts";

/** Poll `fn` until it returns a truthy value (waits on observed state; the ceiling only turns a hang into a failure). */
export async function waitFor<T>(fn: () => T | Promise<T>, what: string, timeoutMs = 10_000): Promise<NonNullable<T>> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(5);
  }
}

const isDead = (pid: number) => {
  try {
    return must(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1], "value").startsWith("Z");
  } catch {
    return true;
  }
};
/** Poll until the process `pid` is gone or a zombie (observed state). */
export const gone = (pid: number) => waitFor(() => isDead(pid), `pid ${pid} to exit`);
export const alive = (pid: number) => !isDead(pid);

/** SIGKILL a process this test started; fine if it is already gone (ESRCH), any other failure still throws. */
export function killIfRunning(pid: number): void {
  try {
    process.kill(pid, "SIGKILL");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
  }
}
