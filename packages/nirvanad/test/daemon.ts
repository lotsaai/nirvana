import { join } from "node:path";

async function terminateWindows(pid: number) {
  // Keep handles to the runtime and workerd before Windows tears down the launcher. Workerd can still hold the
  // data directory after stdout closes, so wait for process exit rather than trying to remove a locked directory.
  const command = `
    $ErrorActionPreference = 'Stop'
    $launcher = Get-Process -Id ${pid}
    $processes = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId
    $parents = @(${pid})
    $descendants = while ($parents.Count) {
      $parents = @($processes | Where-Object { $_.ParentProcessId -in $parents } | ForEach-Object ProcessId)
      $parents
    }
    $children = if ($descendants) { Get-Process -Id $descendants -ErrorAction SilentlyContinue }
    Stop-Process -InputObject $launcher -Force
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
    return { origin, stop: () => (stopped ??= stop()) };
  }
}
