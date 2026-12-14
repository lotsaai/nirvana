import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { createRedactor } from "../src/index.ts";

// Canaries are generated per run; nothing in this file is a real credential.
const tok = (n = 24) => randomBytes(n).toString("hex").slice(0, n);

type Cyclic = { a: { s: string }; b: { s: string }; self?: Cyclic | string };

describe("redaction", () => {
  test("exact secret values (>= 8 chars) are removed from every string, key and nesting level", () => {
    const worker = `wk-${tok()}`;
    const cred = `${tok(12)}"quote\\slash`; // needs JSON escaping when embedded in JSON text
    const redact = createRedactor([worker, cred]);
    const payload = {
      summary: `used ${worker} to log in`,
      nested: { deep: [{ out: `x ${cred} y` }, 3, null, true], [`key-${worker}`]: "v" },
      asJson: JSON.stringify({ leaked: cred }),
      list: [`${worker}${worker}`],
    };
    const out = JSON.stringify(redact(payload));
    expect(out).not.toContain(worker);
    expect(out).not.toContain(cred);
    expect(out).not.toContain(JSON.stringify(cred).slice(1, -1));
    expect(out).toContain("[redacted]");
    const r = redact(payload) as typeof payload;
    // a secret embedded in JSON text is found in its escaped form (checked on the value, not on re-encoded output)
    expect(r.asJson).not.toContain(JSON.stringify(cred).slice(1, -1));
    expect(JSON.parse(r.asJson)).toEqual({ leaked: "[redacted]" });
    // shape is preserved
    expect(r.nested.deep[1]).toBe(3);
    expect(r.nested.deep[2]).toBeNull();
    expect(r.nested.deep[3]).toBe(true);
  });

  test("the input is not modified", () => {
    const secret = tok();
    const input = { a: { b: `s ${secret}` } };
    createRedactor([secret])(input);
    expect(input.a.b).toBe(`s ${secret}`);
  });

  test("secrets shorter than 8 characters are ignored (they would redact ordinary text)", () => {
    const redact = createRedactor(["short", "1234567"]);
    expect(redact({ t: "a short 1234567 text" })).toEqual({ t: "a short 1234567 text" });
    expect(createRedactor(["12345678"])({ t: "id 12345678" })).toEqual({ t: "id [redacted]" });
  });

  test("token patterns: sk-ant-, ghp_, github_pat_, Bearer", () => {
    const redact = createRedactor([]);
    const a = `sk-ant-api03-${tok(40)}`;
    const g = `ghp_${tok(36)}`;
    const p = `github_pat_${tok(40)}`;
    const b = `Bearer ${tok(32)}`;
    const out = JSON.stringify(redact({ result: { summary: `k=${a}`, log: [`${g}`, { h: `Authorization: ${b}` }, p] } }));
    for (const s of [a, g, p, b, b.slice(7)]) expect(out).not.toContain(s);
    expect(out.match(/\[redacted\]/gu)?.length).toBe(4);
    expect(out).toContain("Authorization: [redacted]");
  });

  test("ordinary text and short lookalikes are left alone", () => {
    const redact = createRedactor([]);
    const text = { a: "sk-ant- is the prefix", b: "the Bearer is here", c: "ghp_short" };
    expect(redact(text)).toEqual(text);
  });

  test("a longer secret that contains a shorter one is replaced whole", () => {
    const base = tok(10);
    const full = `${base}-${tok(10)}`;
    expect(createRedactor([base, full])({ t: `x ${full} y` })).toEqual({ t: "x [redacted] y" });
  });

  test("row 8: an own __proto__ key survives (as a key, redacted) and does not change the prototype", () => {
    const secret = tok();
    const payload = JSON.parse(`{"__proto__": {"note": "has ${secret}", "x": 1}, "ok": true}`);
    expect(Object.keys(payload)).toEqual(["__proto__", "ok"]);
    const out = createRedactor([secret])(payload);
    expect(Object.keys(out)).toEqual(["__proto__", "ok"]);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe('{"__proto__":{"note":"has [redacted]","x":1},"ok":true}');
  });

  test("cycles do not hang; shared (non-cyclic) references are redacted both times", () => {
    const secret = tok();
    const shared = { s: secret };
    const cyc: Cyclic = { a: shared, b: shared };
    cyc.self = cyc;
    const out = createRedactor([secret])(cyc);
    expect(out.a.s).toBe("[redacted]");
    expect(out.b.s).toBe("[redacted]");
    expect(out.self).toBe("[circular]");
  });
});
