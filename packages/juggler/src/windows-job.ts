import { connect, createServer } from "node:net";
import { join } from "node:path";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { PinnedProcess, WindowsJob } from "@openclaw/proc-safe/windows-job";
import type { ProcessIdentity } from "./identity.ts";
import { release } from "./launch.ts";

const stopPipe = (pid: number, start: number): string => `\\\\.\\pipe\\nirvana-guard-${pid}-${start}`;

function pinOwner(pid: number, start: number): PinnedProcess | null {
  try {
    return PinnedProcess.open(pid, { expect: { startTimeMicros: start }, access: "lifetime-owner" });
  } catch (error) {
    // A retained but exited process can still be opened, but Windows can no longer supply its image.
    const found = readProcessIdentity(pid);
    if (found && !found.exited && found.startTimeMicros === start) throw error;
    return null;
  }
}

/** A recovered daemon asks the owner to drain the job, then waits on the same process it verified. */
export async function stopWindowsJob({ pid, start, startSinceBoot }: ProcessIdentity): Promise<void> {
  if (startSinceBoot !== null) return;
  using owner = pinOwner(pid, start);
  if (!owner) return;
  const path = stopPipe(pid, start);
  let requested = false;
  while (!owner.identity.exited) {
    if (!requested) {
      const { promise, resolve, reject } = Promise.withResolvers<boolean>();
      const socket = connect(path);
      socket.once("end", () => resolve(true));
      socket.once("close", () => resolve(false));
      socket.once("error", (error: NodeJS.ErrnoException) => {
        // A stop can race guard startup or normal exit, before or after it listens.
        if (error.code !== "ENOENT" && error.code !== "ECONNREFUSED" && error.code !== "ECONNRESET") reject(error);
      });
      socket.resume();
      requested = await promise;
    }
    await Bun.sleep(10);
  }
}

/** The guard stays outside its job, with the only job handle, until all members are gone. */
export async function runWindowsJob(argument: string, env: NodeJS.ProcessEnv): Promise<number> {
  const identity = readProcessIdentity(process.pid);
  if (!identity) throw new Error("the Windows job owner could not identify itself");
  const start = Promise.withResolvers<null>();
  const stopped = Promise.withResolvers<null>();
  let stopping = false;
  const stop = (): void => {
    stopping = true;
    stopped.resolve(null);
  };
  process.once("message", () => start.resolve(null));
  process.once("disconnect", stop);
  const server = createServer((socket) => {
    stop();
    socket.on("error", () => socket.destroy());
    socket.end();
  });
  const listening = Promise.withResolvers<null>();
  server.once("error", listening.reject);
  server.listen(stopPipe(process.pid, identity.startTimeMicros), () => listening.resolve(null));
  await listening.promise;
  server.off("error", listening.reject);
  try {
    await Promise.race([start.promise, stopped.promise]);
    if (stopping) return 1;
    using job = WindowsJob.create({ killOnJobClose: true });
    const ready = Promise.withResolvers<number>();
    const runner = Bun.spawn([process.execPath, join(import.meta.dir, "launcher.ts"), argument], {
      env,
      stdio: ["inherit", "inherit", "inherit"],
      ipc: ready.resolve,
    });
    try {
      // The runner sends its birth time and waits for release. Pin that exact process before admitting it.
      const startTimeMicros = await Promise.race([ready.promise, runner.exited.then(() => null), stopped.promise]);
      if (startTimeMicros === null || stopping) return 1;
      using member = PinnedProcess.open(runner.pid, { expect: { startTimeMicros }, access: "job-member" });
      if (!member || member.identity.exited) return 1;
      job.assignProcess(member);
      release(runner);
      return (await Promise.race([runner.exited, stopped.promise])) ?? 1;
    } finally {
      // Also lets an unreleased runner exit if assignment failed.
      runner.disconnect();
      if (job.accounting().activeProcesses !== 0) {
        job.terminate(1);
        // Termination is asynchronous; a Job Object is not a general-purpose empty-job wait handle.
        while (job.accounting().activeProcesses !== 0) await Bun.sleep(10);
      }
      await runner.exited;
    }
  } finally {
    server.close();
  }
}
