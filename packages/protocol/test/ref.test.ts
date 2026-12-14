import { describe, expect, test } from "bun:test";
import type { Json } from "../src/index.ts";
import { checkRefFormat, validateBaseRef } from "../src/index.ts";

const git = Bun.which("git");
if (!git) console.warn("WARNING: git not found; the validator differential test is skipped");

// The 33 names from the plan's experiment plus the reserved/expression cases.
const NAMES = [
  "main",
  "feature/x",
  "refs/heads/main",
  "main~1",
  "main^",
  "a:b",
  "a?b",
  "a*b",
  "a[b",
  "a b",
  "a..b",
  "a@{b",
  "@",
  "/a",
  "a/",
  "a//b",
  ".a",
  "a/.b",
  "a.lock",
  "a/b.lock",
  "a.",
  "-a",
  "a\\b",
  "a\x01b",
  "",
  "HEAD",
  "FETCH_HEAD",
  "refs/pull/1/head",
  "refs/heads/agent",
  "refs/heads/agent/x",
  "feat-1",
  "ünï",
  "a@b",
  "refs/heads/main~1",
  "a\x7fb",
  "a/b/c",
  "v1.2.3",
  "a.b",
  "a/.lock",
  "@{u}",
  "a/b.",
  "refs/tags/v1",
];

async function gitAccepts(name: string): Promise<boolean> {
  const p = Bun.spawn(["git", "check-ref-format", "--allow-onelevel", name], { stdout: "ignore", stderr: "ignore" });
  return (await p.exited) === 0;
}

describe("checkRefFormat vs git check-ref-format", () => {
  test.skipIf(!git)("agrees with git on every name, as a full ref and under refs/heads/", async () => {
    const diffs: string[] = [];
    for (const n of NAMES) {
      // As a full ref (needs two components for git) and as the tail of refs/heads/, which is how short names are used.
      for (const full of [n, `refs/heads/${n}`]) {
        if (full.startsWith("-")) continue; // git parses it as an option; leading "-" is a validateBaseRef rule, not a ref-format rule
        const g = await gitAccepts(full);
        const t = checkRefFormat(full);
        if (g !== t) diffs.push(`${JSON.stringify(full)} git=${g} ts=${t}`);
      }
    }
    expect(diffs).toEqual([]);
  });
});

describe("validateBaseRef", () => {
  const ok = (s: string) => expect(validateBaseRef(s)).toMatchObject({ ok: true });
  const no = (s: Json | undefined) => expect(validateBaseRef(s)).toMatchObject({ ok: false });
  test("accepts names, full refs and full-length lowercase ids", () => {
    for (const s of ["main", "feature/x", "v1.2.3", "refs/heads/main", "refs/tags/v1", "ünï", "abcd", "ABCDEF"]) ok(s);
    ok("a".repeat(40));
    ok("0123456789abcdef".repeat(4));
  });
  test("reports what it accepted", () => {
    expect(validateBaseRef("main")).toEqual({ ok: true, kind: "name", value: "main" });
    expect(validateBaseRef("refs/tags/v1")).toEqual({ ok: true, kind: "ref", value: "refs/tags/v1" });
    expect(validateBaseRef("a".repeat(40))).toMatchObject({ kind: "sha" });
  });
  test("rejects revision expressions, reserved refs and bad shapes", () => {
    for (const s of [
      "main~1",
      "main^",
      "main^{commit}",
      "@{u}",
      "refs/heads/main~1",
      "a:b",
      "a b",
      "a..b",
      "-main",
      "--upload-pack=x",
      "FETCH_HEAD",
      "HEAD",
      "refs/pull/1/head",
      "refs/jj/keep/x",
      "refs/heads/agent",
      "refs/heads/agent/t1",
      "agent",
      "agent/t1",
      "refs/remotes/origin/main",
      "refs/stash",
      "",
      `${"A".repeat(40).toUpperCase()}~1`,
    ])
      no(s);
    for (const s of [undefined, null, 5, {}]) no(s);
  });
  test("a 40-hex id that is not lowercase is just a name, never a sha", () => {
    expect(validateBaseRef("A".repeat(40))).toEqual({ ok: true, kind: "name", value: "A".repeat(40) });
  });
});
