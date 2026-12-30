import { required } from "@nirvana/runtime";
import { smoke } from "./smoke.ts";

interface DeploySteps {
  deploy(environment: "smoke" | "", release: string): Promise<void>;
  fetchHealth(url: URL, init: RequestInit): Promise<Response>;
  pause(milliseconds: number): Promise<void>;
  smoke(origin: string, token: string): Promise<void>;
}

export async function deployRelease(url: URL, token: string, steps: DeploySteps): Promise<void> {
  const release = crypto.randomUUID();
  await steps.deploy("smoke", release);
  const health = new URL("/healthz", url);
  for (const delay of [0, 250, 500, 1000, 2000, 4000]) {
    if (delay) await steps.pause(delay);
    const response = await steps.fetchHealth(health, { redirect: "error", signal: AbortSignal.timeout(2000) }).catch(() => undefined);
    if (response?.ok && response.headers.get("Nirvana-Release") === release) {
      await steps.smoke(url.origin, token);
      await steps.deploy("", release);
      return;
    }
  }
  throw new Error("Smoke URL is not serving this release");
}

async function deploy(environment: "smoke" | "", release: string): Promise<void> {
  const child = Bun.spawn(["wrangler", "deploy", "--env", environment, "--var", `NIRVANA_RELEASE:${release}`], {
    stdout: "inherit",
    stderr: "inherit",
  });
  if ((await child.exited) !== 0) throw new Error("Worker deployment failed");
}
if (import.meta.main) {
  const url = new URL(required(process.env, "NIRVANA_SMOKE_URL"));
  if (url.protocol !== "https:") throw new Error("NIRVANA_SMOKE_URL requires HTTPS");
  const token = required(process.env, "NIRVANA_SMOKE_ADMIN_TOKEN");
  await deployRelease(url, token, { deploy, fetchHealth: fetch, pause: Bun.sleep, smoke });
}
