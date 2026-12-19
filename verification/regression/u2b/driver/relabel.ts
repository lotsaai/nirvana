// Name the anonymous steps of an ITF trace written by `quint run --mbt` for the S3-U03 model.
//
// quint 0.35.0 records `mbt::actionTaken = ""` for env_lose and env_repeat: each is `all { ..., any { all {...},
// all {...} } }`, and the inner `any` over anonymous branches overwrites the action name. quint-connect refuses an
// anonymous step after step 0. This names such a step from its state change, which is unique: exactly one of the two
// queues loses its head (env_lose) or gains a copy of its head (env_repeat), env.loss drops by one, and every other
// variable is unchanged. Anything else is refused, so a step is never named by guess. The chosen queue is added as the
// pick `dir` ("toCp" or "toW"), which the driver needs and the model leaves unrecorded. States are not edited.

import type { Json } from "../../../../packages/protocol/src/json.ts";

type Raw = { [k: string]: Json };
export type Itf = { vars: string[]; states: Raw[]; [k: string]: Json };

const canon = (v: Json | undefined): string => JSON.stringify(v);
const big = (v: Json | undefined): number => Number((v as { "#bigint": string })["#bigint"]);

export function relabel(trace: Itf, prefix: string): { trace: Itf; named: number } {
  let named = 0;
  const states = trace.states.map((st, i) => {
    if (i === 0 || st["mbt::actionTaken"] !== "") return st;
    const prev = trace.states[i - 1] as Raw;
    const net0 = prev[`${prefix}net`] as { toCp: Json[]; toW: Json[] };
    const net1 = st[`${prefix}net`] as { toCp: Json[]; toW: Json[] };
    const loss0 = big((prev[`${prefix}env`] as Raw).loss);
    const loss1 = big((st[`${prefix}env`] as Raw).loss);
    for (const v of trace.vars) {
      if (v === "net" || v === "env") continue;
      if (canon(prev[`${prefix}${v}`]) !== canon(st[`${prefix}${v}`])) throw new Error(`anonymous step ${i}: ${v} changed`);
    }
    const env0 = { ...(prev[`${prefix}env`] as Raw), loss: null };
    const env1 = { ...(st[`${prefix}env`] as Raw), loss: null };
    if (canon(env0) !== canon(env1) || loss1 !== loss0 - 1) throw new Error(`anonymous step ${i}: not a loss-budget step`);
    const cands: { action: string; dir: "toCp" | "toW" }[] = [];
    for (const dir of ["toCp", "toW"] as const) {
      const other = dir === "toCp" ? "toW" : "toCp";
      if (canon(net0[other]) !== canon(net1[other])) continue;
      const a = net0[dir];
      const b = net1[dir];
      if (a.length > 0 && canon(a.slice(1)) === canon(b)) cands.push({ action: "env_lose", dir });
      if (a.length > 0 && canon([...a.slice(0, 1), ...a]) === canon(b)) cands.push({ action: "env_repeat", dir });
    }
    if (cands.length !== 1) throw new Error(`anonymous step ${i}: ${cands.length} readings`);
    const c = cands[0] as { action: string; dir: string };
    named++;
    const picks = { ...(st["mbt::nondetPicks"] as Raw), dir: { tag: "Some", value: c.dir } };
    return { ...st, "mbt::actionTaken": c.action, "mbt::nondetPicks": picks };
  });
  return { trace: { ...trace, states }, named };
}
