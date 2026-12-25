#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

// `gt pr` with the flags that the daemon uses, for a forge that is a bare repository. Its PRs are in a file.

type Pr = { url: string; state: string; draft: boolean; head: string; base: string; title: string; body: string; repo: string };
const file = join(homedir(), "prs.json");
const prs: Pr[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
const text = { type: "string" } as const;
const { positionals, values: v } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    repo: { ...text, short: "R" },
    json: text,
    head: text,
    state: text,
    base: text,
    title: text,
    body: text,
    draft: { type: "boolean", default: false },
  },
});
const [, command, url] = positionals;
const view = (pr: Pr) => {
  const { stdout } = Bun.spawnSync(["git", "-C", `${pr.repo}.git`, "rev-parse", `refs/heads/${pr.head}`]);
  return { ...pr, head_sha: stdout.toString().trim() };
};
const pr = prs.find((p) => p.url === url);
if (command === "list") console.log(JSON.stringify(prs.filter((p) => p.head === v.head && p.state === v.state).map(view)));
else if (command === "create") {
  const { head = "", base = "", title = "", body = "", repo = "", draft } = v;
  if (prs.some((p) => p.head === head)) throw new Error("the branch has a PR");
  const address = `http://forge.test/o/r/pulls/${prs.length + 1}`;
  prs.push({ url: address, state: "open", draft, head, base, title, body, repo });
  console.log(address);
} else if (!pr) throw new Error(`no PR ${url}`);
else if (command === "view") console.log(JSON.stringify(view(pr)));
else if (command === "edit") {
  pr.body = v.body ?? pr.body;
  if (v.draft) pr.draft = true;
} else if (command === "ready") pr.draft = false;
else if (command === "draft") pr.draft = true;
else throw new Error(`unknown command ${command}`);
writeFileSync(file, JSON.stringify(prs));
