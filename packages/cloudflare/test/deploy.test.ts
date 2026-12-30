import { expect, test } from "bun:test";
import { deployRelease } from "../src/deploy.ts";

function rollout(probe: (release: string, attempt: number) => Response, smokeError?: Error) {
  const calls: string[] = [];
  const pauses: number[] = [];
  let release = "";
  let attempt = 0;
  const result = deployRelease(new URL("https://smoke.example/some/path"), "token", {
    async deploy(environment, deployedRelease) {
      if (environment === "smoke") {
        release = deployedRelease;
        calls.push("smoke deploy");
      } else {
        expect(deployedRelease).toBe(release);
        calls.push("production deploy");
      }
    },
    async fetchHealth(url) {
      expect(url.href).toBe("https://smoke.example/healthz");
      calls.push("health probe");
      attempt += 1;
      return probe(release, attempt);
    },
    async pause(delay) {
      if (pauses.length >= 10) throw new Error("Health polling exceeded its retry budget");
      pauses.push(delay);
    },
    async smoke(origin, token) {
      expect(origin).toBe("https://smoke.example");
      expect(token).toBe("token");
      calls.push("smoke suite");
      if (smokeError) throw smokeError;
    },
  });
  return { calls, pauses, result };
}

function health(release: string, status = 200): Response {
  return new Response(null, { status, headers: { "Nirvana-Release": release } });
}

test("production waits for release propagation and a successful smoke suite", async () => {
  const { calls, pauses, result } = rollout((release, attempt) => {
    if (attempt === 1) return health("old release");
    if (attempt === 2) throw new Error("Connection refused");
    if (attempt === 3) return health(release, 503);
    return health(release);
  });
  await result;
  expect(calls).toEqual([
    "smoke deploy",
    "health probe",
    "health probe",
    "health probe",
    "health probe",
    "smoke suite",
    "production deploy",
  ]);
  expect(pauses).toHaveLength(3);
  expect(pauses.every((delay, index) => delay > (pauses[index - 1] ?? 0))).toBe(true);
});

test("persistent release mismatch blocks smoke and production deploy", async () => {
  const { calls, pauses, result } = rollout(() => health("old release"));
  await expect(result).rejects.toThrow("Smoke URL is not serving this release");
  expect(pauses.length).toBeGreaterThan(0);
  expect(calls).toEqual(["smoke deploy", ...Array.from({ length: pauses.length + 1 }, () => "health probe")]);
});

test("a failed smoke suite blocks production even after release propagation", async () => {
  const { calls, result } = rollout((release) => health(release), new Error("Smoke suite failed"));
  await expect(result).rejects.toThrow("Smoke suite failed");
  expect(calls).toEqual(["smoke deploy", "health probe", "smoke suite"]);
});
