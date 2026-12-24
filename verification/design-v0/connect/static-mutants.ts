import { equal, ok } from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const root = join(import.meta.dir, "../../..");
const temp = mkdtempSync(join(tmpdir(), "nirvana-static-"));
const config = join(import.meta.dir, "structural.json");
const moduleState = "mutable control-plane module state";
const fieldState = "mutable control-plane field";
const sources = {
  "nirvanad/src/timer.ts": ["export function probe(ctx) { return ctx.storage.setAlarm(0); }", "control-plane timer"],
  "nirvanad/src/computed-timer.ts": ['export function probe(ctx) { return ctx.storage["setAlarm"](0); }', "control-plane timer"],
  "nirvanad/src/sql-order.ts": ["export const query = `SELECT * FROM jobs ORDER BY created_at`;", "non-UUID ordering or fencing"],
  "nirvanad/src/orm-order.ts": ["export const list = (q, jobs) => q['orderBy'](jobs.createdAt);", "order by UUID id only"],
  "nirvanad/src/status-order.ts": ["export const list = (q, schema) => q.orderBy(schema.jobs.status);", "order by UUID id only"],
  "nirvanad/src/host-order.ts": ["export const list = (q, schema) => q.orderBy(asc(schema.workers.host));", "order by UUID id only"],
  "nirvanad/src/sql-sequence.ts": ["export const query = 'SELECT seq FROM jobs';", "non-UUID ordering or fencing"],
  "workspaced/src/member-sequence.ts": ["export const newest = (job) => job.sequence;", "non-UUID ordering or fencing"],
  "nirvanad/src/impure.ts": ["export const limit = 2 * readLimit();", moduleState],
  "nirvanad/src/module-map.ts": ["export const cache = new Map<string, string>();", moduleState],
  "nirvanad/src/module-object.ts": ["export const cache: Record<string, string> = {};", moduleState],
  "nirvanad/src/module-array.ts": ["export const cache = [] as readonly string[];", moduleState],
  "nirvanad/src/function-cache.ts": ["export function handle() { (handle as Handler).cache ??= new Map(); }", moduleState],
  "nirvanad/src/function-alias.ts": ["export function handle() { const alias = handle; Object.assign(alias, {count: 1}); }", moduleState],
  "nirvanad/src/function-delete.ts": ["export function handle() { delete handle.cache; }", moduleState],
  "nirvanad/src/function-count.ts": ["export function handle() { ++handle.count; }", moduleState],
  "nirvanad/src/function-mutate.ts": ["export function handle() { handle.cache.set('job', 1); }", moduleState],
  "nirvanad/src/features/executions/service.ts": ["export const OK = {ok:true};", moduleState],
  "nirvanad/src/features/contract/model.ts": ["export const JOB_STATUS = ['queued'];", moduleState],
  "nirvanad/src/features/auth/service.ts": [
    "const UNAUTHORIZED = Object.freeze({}); export function f(k) { UNAUTHORIZED[k] = 1; }",
    moduleState,
  ],
  "nirvanad/src/module-write.ts": ["export function read() {} read.cache = [];", moduleState],
  "nirvanad/src/field-object.ts": ["export class ControlObject { private readonly cache = { current: null }; }", fieldState],
  "nirvanad/src/control-object.ts": ["export class ControlObject { private readonly settings = ['pending']; }", fieldState],
  "nirvanad/src/default-export.ts": ["export default Object.create(null);", moduleState],
  "nirvanad/src/field-array.ts": ["export class ControlObject { readonly queue = ['pending']; }", fieldState],
  "nirvanad/src/field-constructor.ts": ["export class ControlObject { constructor(readonly queue: string[] = []) {} }", fieldState],
  "nirvanad/src/global-cache.ts": ["export function remember() { globalThis['jobs'] ??= {}; }", "control-plane global state access"],
  "workspaced/src/new-id.ts": ["export const newId = () => Bun.randomUUIDv7();", "identity outside control-plane UUID v7 allocator"],
  "fixture-extra/src/sdk.ts": ["export const adapter = () => import('@earendil-works/pi-coding-agent');", "SDK outside adapter"],
} as const;

try {
  for (const [file, [source]] of Object.entries(sources)) {
    const path = join(temp, "packages", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  writeFileSync(
    join(temp, "packages/nirvanad/src/request-local.ts"),
    "const handle = Object.freeze({ok:true}); export function f(handle) { const a = []; a.push(1); handle.ok = false; }",
  );
  const contract = join(temp, "good/packages/nirvanad/src/features/contract");
  mkdirSync(contract, { recursive: true });
  writeFileSync(
    join(contract, "model.ts"),
    `
    const terminal = Object.freeze(["completed"] as const);
    const statuses = Object.freeze(["queued", ...terminal]);
    const schema = strict({ status: t.Union(statuses) });
    export const models = Object.freeze({ schema, socketQuery: strict({}), key: id(), name: t.String() });
  `,
  );
  const good = join(contract, "../..");
  writeFileSync(join(good, "other.ts"), "export const BASE_LIMIT = 1024;");
  mkdirSync(join(good, "features/storage"), { recursive: true });
  writeFileSync(
    join(good, "features/storage/schema.ts"),
    `
    export const ordinary = index("ordinary").on(jobs.id);
    export const unique = uniqueIndex("unique").on(jobs.key).where(active);
  `,
  );
  writeFileSync(
    join(good, "control-object.ts"),
    `
    import { BASE_LIMIT } from "./other.ts";
    export const DOUBLE_LIMIT = BASE_LIMIT * 2;
    export const LIST = Object.freeze([BASE_LIMIT]);
    export const err = "events arrived out of sequence from the agent";
    export const dispatch = (q, jobs) => q.orderBy(desc(jobs.priority), desc(jobs.weight), asc(jobs.id));
    export const label = "alarm";
    export const byJob = (q, lease) => q.orderBy(asc(lease.job_id), desc(lease.leaseId));
    export const byId = (q, schema) => q.orderBy(schema.jobs.id, asc(schema.leases.job_id));
    export const ranked = (q, alias) => q.orderBy(desc(alias.priority), sql\`CASE WHEN heavy THEN \${alias.weight} ELSE 0 END\`, alias.id);
    export const limits = Object.freeze({ minimum: -1, maximum: 16 * 1024 });
    export function order(seq) { return seq + " in sequence"; }
    export class ControlObject {
      readonly bucket: R2Bucket;
      readonly settings: Settings;
      constructor(env) {
        this.bucket = env.TRANSCRIPTS;
        this.settings = { leaseTtl: Number(env.LEASE_TTL ?? 30), notifyLimit: Number(env.NOTIFY_LIMIT ?? 1),
          notifyInterval: Number(env.NOTIFY_INTERVAL ?? 5) };
      }
    }
  `,
  );
  const valid = Bun.spawnSync({ cmd: [join(root, "node_modules/.bin/oxlint"), "-c", config, "good/packages"], cwd: temp });
  equal(valid.exitCode, 0, valid.stdout.toString() + valid.stderr.toString());
  const lint = Bun.spawnSync({
    cmd: [join(root, "node_modules/.bin/oxlint"), "-c", config, "-f", "unix", "packages"],
    cwd: temp,
  });
  const lintOutput = lint.stdout.toString() + lint.stderr.toString();
  equal(lint.exitCode, 1, lintOutput);
  ok(!lintOutput.includes("request-local.ts"), lintOutput);
  const diagnostics = lintOutput.split("\n");
  for (const [file, [, message]] of Object.entries(sources)) {
    ok(
      diagnostics.some((line) => line.includes(file) && line.includes(message) && line.includes("nirvana(boundaries)")),
      `missing ${message} for ${file}\n${lintOutput}`,
    );
  }

  const migrations = join(root, "packages/nirvanad/drizzle");
  const fixture = join(temp, "migrations");
  mkdirSync(fixture);
  for (const name of readdirSync(migrations).filter((name) => name.endsWith(".sql"))) {
    copyFileSync(join(migrations, name), join(fixture, name));
  }
  const additions = join(fixture, "zz-mutant.sql");
  for (const [sql, diagnostic] of [
    ["CREATE TABLE cache(id text PRIMARY KEY NOT NULL);", "§5.2 SQLite tables must match the design"],
    ["CREATE TEMP TABLE queue(id text PRIMARY KEY NOT NULL);", "§5.2 SQLite tables must match the design"],
    ["ALTER TABLE jobs ADD COLUMN seq INTEGER;", "non-UUID ordering in jobs"],
    ["ALTER TABLE jobs RENAME COLUMN id TO external_id;", "§5.2 expected an id primary key in jobs"],
    ["DROP INDEX leases_one_unreleased;", "§5.2 missing unique unreleased lease per job"],
  ] as const) {
    writeFileSync(additions, sql);
    const check = Bun.spawnSync({ cmd: [process.execPath, "run", join(import.meta.dir, "schema.ts"), fixture] });
    const checkOutput = check.stdout.toString() + check.stderr.toString();
    equal(check.exitCode, 1, checkOutput);
    equal(checkOutput.includes(diagnostic), true, `missing ${diagnostic} for ${sql}\n${checkOutput}`);
  }
  console.log("PASS static boundaries and migration mutants rejected");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
