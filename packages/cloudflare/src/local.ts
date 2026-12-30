import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { parseAddress, required } from "@nirvana/runtime";
import config from "../wrangler.json" with { type: "json" };

export async function localRuntime(env: NodeJS.ProcessEnv): Promise<Miniflare> {
  const root = resolve(required(env, "NIRVANA_DATA_DIR"));
  const admin = required(env, "NIRVANA_ADMIN_TOKEN");
  const { hostname: host, port } = parseAddress(env, "NIRVANA_LISTEN_ADDR", "127.0.0.1:8787");
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "worker.ts")],
    write: false,
    bundle: true,
    loader: { ".sql": "text" },
    platform: "node",
    format: "esm",
    banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("file:///worker.js");' },
  });
  const [script] = bundle.outputFiles;
  if (!script) throw new Error("No Cloudflare Worker bundle");

  mkdirSync(root, { recursive: true, mode: 0o700 });
  const secret = join(root, "r2.key");
  if (!existsSync(secret)) writeFileSync(secret, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
  const s3Credentials = { accessKeyId: "nirvana-local", secretAccessKey: readFileSync(secret, "utf8") };
  const bindings: Record<string, string> = {
    NIRVANA_ADMIN_TOKEN: admin,
    LOCAL_R2: "1",
    R2_BUCKET: config.vars.R2_BUCKET,
    R2_ACCESS_KEY_ID: s3Credentials.accessKeyId,
    R2_SECRET_ACCESS_KEY: s3Credentials.secretAccessKey,
  };
  for (const name of [
    "NIRVANA_LEASE_TTL_SECONDS",
    "NIRVANA_CHECKPOINT_URL_TTL_SECONDS",
    "NIRVANA_NOTIFY_LIMIT",
    "NIRVANA_NOTIFY_INTERVAL_SECONDS",
  ]) {
    if (env[name] !== undefined) bindings[name] = env[name];
  }
  const runtime = new Miniflare(
    convertV4MiniflareOptions({
      name: config.name,
      host,
      port,
      bindings,
      modules: true,
      script: script.text,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      durableObjects: { CONTROL: { className: "ControlObject", useSQLite: true } },
      resourcePersistencePath: root,
      r2Buckets: { CHECKPOINTS: { id: config.vars.R2_BUCKET, s3Credentials } },
      unsafeLocalExplorer: false,
      cf: false,
      logRequests: false,
    }),
  );
  try {
    const url = await runtime.ready;
    const response = await fetch(new URL("/healthz", url));
    if (!response.ok) throw new Error(`Cloudflare initialization failed: ${await response.text()}`);
    await response.text();
    return runtime;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

if (import.meta.main) {
  const runtime = await localRuntime(process.env);
  console.log(`nirvanad listens on ${(await runtime.ready).origin}`);
  await Bun.stdin.text();
  await runtime.dispose();
}
