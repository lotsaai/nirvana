// Outlives the daemon so it can clean up the launch when the daemon exits.
import { dlopen, ptr } from "bun:ffi";
import type { Launch } from "./launch.ts";
import { stopMarked } from "./marked.ts";

// On Linux --no-orphans can return after signalling a detached child but before it exits.
// Adopt those children here, not in the daemon, so we can wait for this launch alone.
function adoptChildren() {
  const { symbols } = dlopen("libc.so.6", {
    prctl: { args: ["i32", "u64", "u64", "u64", "u64"], returns: "i32" },
    wait: { args: ["ptr"], returns: "i32" },
  });
  const PR_SET_CHILD_SUBREAPER = 36;
  if (symbols.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) !== 0) throw new Error("Cannot adopt orphaned tools");
  return symbols;
}

// Own the job handle here, not in the runner. Every descendant inherits job membership, including Git hooks that
// outlive the Git process. The OS closes the handle and terminates the job even if the guard is forcibly stopped.
function enterWindowsJob(): void {
  const { symbols } = dlopen("kernel32.dll", {
    CreateJobObjectW: { args: ["ptr", "ptr"], returns: "ptr" },
    SetInformationJobObject: { args: ["ptr", "i32", "ptr", "u32"], returns: "i32" },
    OpenProcess: { args: ["u32", "i32", "u32"], returns: "ptr" },
    AssignProcessToJobObject: { args: ["ptr", "ptr"], returns: "i32" },
    CloseHandle: { args: ["ptr"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  });
  const job = symbols.CreateJobObjectW(null, null);
  if (!job) throw new Error(`CreateJobObjectW failed (${symbols.GetLastError()})`);
  const limits = Buffer.alloc(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows
  limits.writeUInt32LE(0x2000, 16); // BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
  if (!symbols.SetInformationJobObject(job, 9, ptr(limits), limits.length))
    throw new Error(`SetInformationJobObject failed (${symbols.GetLastError()})`);
  const self = symbols.OpenProcess(0x101, 0, process.pid); // PROCESS_SET_QUOTA | PROCESS_TERMINATE
  if (!self) throw new Error(`OpenProcess failed (${symbols.GetLastError()})`);
  try {
    if (!symbols.AssignProcessToJobObject(job, self)) throw new Error(`AssignProcessToJobObject failed (${symbols.GetLastError()})`);
  } finally {
    symbols.CloseHandle(self);
  }
}

const [command = "", ...args] = process.argv.slice(2);
// The channel is not for the program.
const { NODE_CHANNEL_FD: _fd, NODE_CHANNEL_SERIALIZATION_MODE: _mode, ...env } = process.env;
const marker = "NIRVANA_LAUNCH_ID";
const launchId = process.platform === "darwin" ? crypto.randomUUID() : undefined;
if (launchId) env[marker] = launchId;
let runner: Bun.Subprocess | null = null;
let stopping = false;

// Nothing is started before this process is on record, and is told so.
process.once("message", async () => {
  if (process.platform === "win32") {
    enterWindowsJob();
    const launch: Launch = JSON.parse(Buffer.from(command, "base64url").toString());
    const child = Bun.spawn([...launch.command], {
      cwd: launch.cwd,
      env: { ...env, PATH: launch.path },
      stdio: ["inherit", "inherit", "inherit"],
    });
    await child.exited;
    process.exit(child.exitCode ?? 1);
  }
  const reaper = process.platform === "linux" ? adoptChildren() : null;
  runner = Bun.spawn([command, ...args], { env, stdio: ["inherit", "inherit", "inherit"] });
  await runner.exited;
  if (reaper) {
    while (reaper.wait(null) > 0) {
      // Each blocking wait reaps one child.
    }
  }
  // Bun's macOS tracker can miss an orphan if its intermediate parent exits before the tracker sees it.
  if (stopping && launchId) await stopMarked(marker, launchId);
  process.exit(runner.exitCode ?? 1);
});

function stop(signal: "SIGTERM" | "SIGHUP"): void {
  if (!runner) process.exit(1);
  stopping = true;
  runner.kill(signal);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("disconnect", () => stop("SIGHUP"));
