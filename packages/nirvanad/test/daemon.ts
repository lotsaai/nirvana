import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export async function daemonTestDirectory(prefix: string) {
  const path = await mkdtemp(join(tmpdir(), prefix));
  return {
    path,
    async [Symbol.asyncDispose]() {
      // Windows can still report a sharing violation on persistence files immediately after shutdown.
      const deadline = performance.now() + 2000;
      for (;;) {
        try {
          await rm(path, { recursive: true, force: true });
          return;
        } catch (error) {
          if (
            process.platform !== "win32" ||
            !(error instanceof Error && "code" in error && error.code === "EBUSY") ||
            performance.now() >= deadline
          ) {
            throw error;
          }
          await Bun.sleep(25);
        }
      }
    },
  };
}

async function terminateWindows(pid: number) {
  // Only the Bun runtime and its workerd own the persisted data. Windows can also list a console host beneath
  // the launcher, but the console belongs to the surrounding session and need not exit with nirvanad.
  const bun = basename(process.execPath).replaceAll("'", "''");
  const command = `
    $ErrorActionPreference = 'Stop'
    $launcher = Get-Process -Id ${pid} -ErrorAction SilentlyContinue
    $processes = Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId
    $runtime = @($processes | Where-Object { $_.ParentProcessId -eq ${pid} -and $_.Name -eq '${bun}' })
    $workerd = $processes | Where-Object { $_.ParentProcessId -in $runtime.ProcessId -and $_.Name -eq 'workerd.exe' }
    $ids = @($runtime.ProcessId; $workerd.ProcessId) | Where-Object { $_ }
    $children = if ($ids) { Get-Process -Id $ids -ErrorAction SilentlyContinue }
    if ($launcher) {
      try { Stop-Process -InputObject $launcher -Force }
      catch { if (!$launcher.HasExited) { throw } }
    }
    if ($children) { Wait-Process -InputObject $children -Timeout 8 }
  `;
  const stopper = Bun.spawn(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command], { stderr: "pipe" });
  const [code, error] = await Promise.all([stopper.exited, new Response(stopper.stderr).text()]);
  if (code !== 0) throw new Error(`could not stop nirvanad: ${error.trim()}`);
}

export async function startNirvanad(dataDir: string, token: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts")], {
    env: { PATH: process.env.PATH, NIRVANA_DATA_DIR: dataDir, NIRVANA_LISTEN_ADDR: "127.0.0.1:0", NIRVANA_ADMIN_TOKEN: token },
    stdout: "pipe",
    stderr: "inherit",
  });
  const stdout = child.stdout.getReader();
  const decoder = new TextDecoder();
  let output = "";
  for (;;) {
    const chunk = await stdout.read();
    if (chunk.done) throw new Error(`nirvanad exited ${await child.exited} before listening: ${output}`);
    output += decoder.decode(chunk.value, { stream: true });
    const origin = /^nirvanad listens on (http:\/\/127\.0\.0\.1:\d+)\r?\n/mu.exec(output)?.[1];
    if (!origin) continue;

    // The runtime inherits stdout and can still be draining when its launcher has exited.
    const drained = (async () => {
      while (!(await stdout.read()).done);
    })();
    let stopped: Promise<void> | undefined;
    const stop = async () => {
      if (process.platform === "win32") {
        await terminateWindows(child.pid);
        const code = await child.exited;
        if (code === 0) throw new Error("nirvanad exited normally instead of being terminated");
      } else {
        child.kill("SIGTERM");
        const code = await child.exited;
        if (code !== 0 || child.signalCode !== null) throw new Error(`nirvanad exited with ${child.signalCode ?? code}`);
      }
      await drained;
    };
    const dispose = () => (stopped ??= stop());
    return { origin, stop: dispose, [Symbol.asyncDispose]: dispose };
  }
}
