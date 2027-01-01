import { test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { transformITFValue } from "@firfi/quint-connect";
import { z } from "zod";

export const tag = z.object({ tag: z.string() }).transform((v) => v.tag);
export function get<K, V>(map: ReadonlyMap<K, V>, key: K): V {
  const value = map.get(key);
  if (value === undefined) throw new Error(`missing ${key}`);
  return value;
}
const expression = z.object({
  id: z.number(),
  kind: z.string(),
  name: z.string().optional(),
  opcode: z.string().optional(),
  get args(): z.ZodOptional<z.ZodArray<typeof expression>> {
    return z.array(expression).optional();
  },
  get expr(): z.ZodOptional<typeof expression> {
    return expression.optional();
  },
});
type Expr = z.infer<typeof expression>;
const moduleIR = z.object({
  name: z.string(),
  declarations: z.array(z.object({ qualifier: z.string().optional(), name: z.string().optional(), expr: expression.optional() })),
});
const point = z.object({ index: z.number() });
const locations = z.object({ map: z.record(z.string(), z.tuple([z.number(), point, point])) });
const root = resolve(import.meta.dir, "../../.quint");
const read = (file: string) => readFileSync(file, "utf8");

// Named ITF contains state snapshots but no call arguments. Resolve then/expect and shared run prefixes in Quint's own IR.
function inputs(spec: string, dir: string, model: string) {
  const ir = `${dir}/ir.json`,
    spans = `${dir}/locations.json`;
  const result = Bun.spawnSync(["quint", "parse", spec, "--out", ir, "--source-map", spans]);
  if (!result.success) throw new Error(result.stderr.toString() || read(ir));
  const source = read(spec);
  const { map } = locations.parse(JSON.parse(read(spans)));
  const modules = z.object({ modules: z.array(moduleIR) }).parse(JSON.parse(read(ir))).modules;
  const suite = modules.find((m) => m.name === `${model}_test`);
  if (!suite) throw new Error(`missing ${model}_test`);
  const runs = new Map<string, Expr>();
  for (const d of suite.declarations) if (d.qualifier === "run" && d.name && d.expr) runs.set(d.name, d.expr);
  function expand(e: Expr): string[] {
    if (e.kind === "let" && e.expr) return expand(e.expr);
    if (e.kind === "name" && e.name && runs.has(e.name)) return expand(get(runs, e.name));
    if (e.opcode === "then" && e.args) return e.args.flatMap(expand);
    if (e.opcode === "expect" && e.args?.[0]) return expand(e.args[0]);
    const span = map[e.id];
    if (!span) throw new Error(`missing action location ${e.id}`);
    return [source.slice(span[1].index, span[2].index + 1).replace(/\s+/gu, " ")];
  }
  return [...runs].filter(([name]) => name.endsWith("Test")).map(([name, e]) => ({ name, actions: expand(e) }));
}
export interface Step<S> {
  readonly action: string;
  readonly failed: boolean;
  readonly state: S;
}
export function suite<S>(model: string, schema: z.ZodType<S>, play: (steps: readonly Step<S>[], name: string) => Promise<void>) {
  const spec = `${root}/specs/nirvana/${model}_test.qnt`;
  mkdirSync(`${root}/mbt`, { recursive: true });
  const dir = mkdtempSync(`${root}/mbt/${model}-`);
  const runs = inputs(spec, dir, model);
  const result = Bun.spawnSync(["quint", "test", spec, "--backend", "typescript", "--seed", "42", "--out-itf", `${dir}/{test}.itf.json`]);
  if (!result.success || !runs.length) throw new Error(`${spec}: ${result.stdout.toString()} ${result.stderr.toString()}`);
  rmSync(`${dir}/ir.json`);
  rmSync(`${dir}/locations.json`);
  const itf = z.object({ states: z.array(z.looseObject({ "#meta": z.object({ index: z.number() }) })) });
  for (const { name, actions } of runs) {
    const path = `${dir}/${name}.itf.json`;
    const { states } = itf.parse(JSON.parse(read(path)));
    if (states.length !== actions.length) throw new Error(`${path}: ${states.length} states for ${actions.length} calls`);
    if (name === "productionResumeLimitTest" || name === "productionPublicationRetriesTest") {
      if (states.length !== 1 || Object.keys(states[0] ?? {}).length !== 1) throw new Error(`unexpected stateful test ${name}`);
      continue;
    }
    test(`${model}.${name}`, async () => {
      const steps: Step<S>[] = [];
      for (const [i, input] of actions.entries()) {
        const raw = states[i];
        if (!raw || raw["#meta"].index !== i) throw new Error(`${path}: missing step ${i}`);
        const failed = input.endsWith(".fail()");
        if (failed !== (Object.keys(raw).length === 1)) throw new Error(`${path}: invalid step ${i}: ${input}`);
        const state = failed ? steps.at(-1)?.state : schema.parse(transformITFValue(raw));
        if (state === undefined) throw new Error(`missing initial state ${path}`);
        steps.push({ action: input.replace(/\.fail\(\)$/u, ""), failed, state });
      }
      try {
        await play(steps, name);
      } catch (error) {
        throw new Error(`Replay failed: ${path}`, { cause: error });
      }
    });
  }
}
