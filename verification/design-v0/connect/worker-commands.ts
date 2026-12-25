import { equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, runChecked } from "../../../packages/workspace/src/index.ts";
import { readPullRequest } from "../../../packages/workspaced/src/features/forge";
import { resolveBase } from "../../../packages/workspaced/src/features/workspaces";
import { loadConfig } from "../../../packages/workspaced/src/lib/config.ts";
import { git, makeUpstream } from "./helpers.ts";

async function check(name: string, probe: () => Promise<void>) {
  try {
    await probe();
    console.log(`PASS ${name}`);
  } catch (error) {
    process.exitCode = 1;
    console.error(`FAIL ${name}`, error);
  }
}

// Advance the caller's timers, not the independent executable's clock.
async function elapsed(probe: () => Promise<void>) {
  const timer = globalThis.setTimeout;
  const timeout = AbortSignal.timeout;
  const spawn = Bun.spawn;
  const scaled = (ms: number) => Math.ceil(ms / 100_000);
  globalThis.setTimeout = new Proxy(timer, {
    apply(target, receiver, args: Parameters<typeof setTimeout>) {
      args[1] = scaled(args[1] ?? 0);
      return Reflect.apply(target, receiver, args);
    },
  });
  AbortSignal.timeout = (ms) => timeout.call(AbortSignal, scaled(ms));
  Bun.spawn = new Proxy(spawn, {
    apply(target, receiver, args: [object, object?]) {
      const options = Array.isArray(args[0]) ? args[1] : args[0];
      if (options && "timeout" in options && typeof options.timeout === "number") {
        args[Array.isArray(args[0]) ? 1 : 0] = { ...options, timeout: scaled(options.timeout) };
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  try {
    await probe();
  } finally {
    globalThis.setTimeout = timer;
    AbortSignal.timeout = timeout;
    Bun.spawn = spawn;
  }
}

const dir = mkdtempSync(join(tmpdir(), "nirvana-commands-"));
const path = process.env.PATH;
try {
  await check("worker capacity defaults to 5 slots", async () => {
    const env = { NIRVANA_WORKER_NAME: "capacity", NIRVANA_WORKER_TOKEN: "test" };
    equal(loadConfig({ ...env, NIRVANA_WORKER_CAPACITY: "3" }).capacity, 3);
    equal(loadConfig(env).capacity, 5);
  });
  await check("full base commit without a branch or tag", async () => {
    const { bare } = await makeUpstream(dir);
    const id = await git(bare, "commit-tree", "main^{tree}", "-p", "main", "-m", "unreferenced");
    equal(await git(bare, "for-each-ref", "--contains", id), "");
    equal((await resolveBase(bare, id)).commit, id);
  });
  await check("workspace command lifetime", () =>
    elapsed(async () => {
      const out = await runChecked([process.execPath, "-e", 'await Bun.sleep(80); console.log("finished")'], dir);
      equal(out.trim(), "finished");
    }),
  );
  process.env.PATH = dir;
  for (const [tool, host, head] of [
    ["gt", "code.lotsa.ai", { draft: false, head: "work", head_sha: "a".repeat(40) }],
    ["gh", "github.com", { isDraft: false, headRefName: "work", headRefOid: "a".repeat(40) }],
  ] as const) {
    const url = `https://${host}/org/repo/${tool === "gh" ? "pull" : "pulls"}/1`;
    const pr = { url, state: "open", body: "finished", ...head };
    writeFileSync(join(dir, tool), `#!${process.execPath}\nawait Bun.sleep(80);\nconsole.log(${JSON.stringify(JSON.stringify(pr))});\n`, {
      mode: 0o700,
    });
    await check(`${tool} command lifetime`, () =>
      elapsed(async () => {
        equal((await readPullRequest(url)).body, pr.body);
      }),
    );
  }
  await check("complete command output", async () => {
    const size = 2 ** 20 + 37;
    const script = `process.stdout.write("a".repeat(${size}) + "end"); process.stderr.write("b".repeat(${size}) + "end");`;
    const result = await run([process.execPath, "-e", script], dir);
    equal(result.code, 0);
    for (const [stream, char] of [
      ["stdout", "a"],
      ["stderr", "b"],
    ] as const) {
      ok(result[stream] === `${char.repeat(size)}end`, `${stream}: expected ${size + 3} bytes, got ${result[stream].length}`);
    }
  });
} finally {
  if (path === undefined) delete process.env.PATH;
  else process.env.PATH = path;
  rmSync(dir, { recursive: true, force: true });
}
