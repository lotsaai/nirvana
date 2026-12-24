import { deepStrictEqual, equal, ok } from "node:assert/strict";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { git, must, until } from "./helpers.ts";
import { checkpointFiles, checkTranscript } from "./checkpoint.ts";
import { REQUEST_BODY_LIMIT } from "./worker-limit.ts";
import { adminHeaders, fault, fixture, type Mutant } from "./worker-probe.ts";

export const archive = (path: string) => path.endsWith("/checkpoint");
export type Takeover = "diff-present" | "diff-absent" | "archive-absent" | "pushed" | "push-unreported" | "pr-unreported";

export async function takeover(url: string, dir: string, mode: Takeover, mutant?: Mutant) {
  const f = await fixture(url, dir);
  const first = await f.worker("orig", { timers: true });
  const replacement = await f.worker("replacement", { timers: true, mutant });
  const task = `takeover-${mode}`;
  const id = await f.submit(task);
  const prePush = ["diff-present", "diff-absent", "archive-absent"].includes(mode);
  const hook = join(f.upstream.bare, "hooks", "pre-receive");
  const attempted = join(dir, "push-attempted");
  // Refuse the ref update, not its acknowledgement: there is no old push in flight at takeover.
  if (mode === "diff-present" || mode === "diff-absent") writeFileSync(hook, `#!/bin/sh\n: > '${attempted}'\nexit 1\n`, { mode: 0o700 });
  if (mode === "archive-absent") await fault(url, first, { method: "PUT", suffix: "/checkpoint", mode: "block" });
  if (mode === "pushed" || mode === "push-unreported") writeFileSync(join(first.home, "block-pr"), "");
  if (mode === "push-unreported") await fault(url, first, { method: "PUT", suffix: "/branch-pushed", mode: "block" });
  if (mode === "pr-unreported")
    for (const suffix of ["/published", "/result"]) await fault(url, first, { method: "PUT", suffix, mode: "block" });
  try {
    first.start();
    const publishing = await f.state(id, "publishing");
    const origin = must(publishing.executions[0], "original execution");
    const prefix = `/executions/${origin.id}/`;
    if (mode === "archive-absent")
      await until(
        async () => (await f.calls()).some((c) => c.path.startsWith(prefix) && archive(c.path) && c.status === 503),
        "blocked original archive",
      );
    else if (prePush) await until(() => existsSync(attempted), "refused original push");
    else if (mode === "pushed")
      await until(() => {
        const log = join(first.home, "forge-calls");
        return existsSync(log) && readFileSync(log, "utf8").split("\n").includes("create");
      }, "push complete, PR creation blocked");
    else if (mode === "push-unreported") await until(() => f.tip(), "branch updated before publication acknowledgement");
    else await until(() => f.prs().length === 1, "PR created before verification acknowledgement");
    await first.stop("SIGKILL");
    if (existsSync(hook)) unlinkSync(hook);
    const originalTip = await f.tip();
    equal(!!originalTip, !prePush);
    if (originalTip)
      equal(await git(f.upstream.bare, "show", "-s", "--format=%(trailers:key=Nirvana-Execution,valueonly)", originalTip), origin.id);
    const originalBranch = await f.branch();
    const originalPr = f.prs().find((p) => p.head === originalBranch);
    const originalCalls = await f.calls();
    const hasPushRecord = originalCalls.some((c) => c.path.startsWith(prefix) && c.path.endsWith("/branch-pushed") && c.status === 200);
    if (mode === "push-unreported") equal(hasPushRecord, false, "fixture acknowledged the original push");
    equal(!!originalPr, mode === "pr-unreported");
    const archiveResponse = await fetch(`${url}/jobs/${id}/transcript`, { headers: adminHeaders });
    equal(archiveResponse.status, mode === "archive-absent" ? 404 : 200, "original archive presence");
    if (mode !== "archive-absent") {
      const uploads = originalCalls.filter((c) => c.path === `${prefix}checkpoint` && c.method === "PUT");
      deepStrictEqual(
        uploads.map((c) => c.status),
        [200],
        "choose the diff before the first upload",
      );
      const stored = await fetch(`${url}/fixture-checkpoint/${origin.id}`);
      equal(stored.status, 200);
      const compressed = new Uint8Array(await stored.arrayBuffer());
      equal(uploads[0]?.uploaded, compressed.length);
      ok(compressed.length > 0 && compressed.length <= REQUEST_BODY_LIMIT);
      const files = await checkpointFiles(compressed);
      equal(files.base, f.upstream.c2, "checkpoint missing workspace base");
      ok(
        Object.values(files.transcript).some((text) => text.includes(task)),
        "checkpoint missing transcript",
      );
      ok(files.result?.includes("work complete"), "checkpoint missing agent result");
      await checkTranscript(archiveResponse, files.transcript);
      if (mode === "diff-absent") equal(files.diff, undefined, "oversized diff must be omitted entirely");
      else {
        const diff = must(files.diff, "small changes must include their diff");
        ok((await diff.text()).includes(origin.id), "diff does not contain the original worker's edits");
      }
    }
    await f.tick(2);
    replacement.start();
    const settled = await f.state(id, "completed");
    const winner = must(
      settled.executions.find((e) => e.id !== origin.id),
      "replacement execution",
    );
    equal(settled.executions.length, 2);
    equal(settled.executions.find((e) => e.id === origin.id)?.lease.release_reason, "reassigned");
    equal(settled.executions.find((e) => e.id === origin.id)?.result, null);
    equal(winner.lease.release_reason, "finished");
    if (mutant === "ignore-checkpoint") {
      ok(
        (await f.calls()).some(
          (c) => c.path === `${prefix}checkpoint` && c.worker === replacement.config.name && c.upstreamStatus === 200 && c.status === 200,
        ),
        "worker did not receive the original checkpoint",
      );
    }
    const rerun = mode === "archive-absent" || mode === "diff-absent";
    deepStrictEqual(
      replacement.starts().filter((line) => line.startsWith(`${task}:`)),
      rerun ? [`${task}:start::`] : [],
      `${mode}: replacement agent rerun decision`,
    );
    const tip = await f.tip();
    if (originalTip) equal(tip, originalTip, `${mode}: pushed commit changed`);
    equal(await git(f.upstream.bare, "show", `${tip}:takeover.txt`), rerun ? winner.id : origin.id, `${mode}: checkpoint work provenance`);
    if (mode === "diff-present") {
      equal(await git(f.upstream.bare, "ls-tree", tip, "a.txt"), "", "deleted file restored");
      ok((await git(f.upstream.bare, "ls-tree", tip, ".gitignore")).startsWith("100755 "), "executable bit lost");
      const binary = Bun.spawnSync(["git", "-C", f.upstream.bare, "show", `${tip}:binary.dat`]);
      equal(binary.exitCode, 0);
      deepStrictEqual(binary.stdout, Buffer.from([0, 255, 1, 128]));
    }
    const branch = must(await f.branch(), "published branch");
    if (originalBranch) equal(branch, originalBranch);
    const prs = f.prs().filter((p) => p.head === branch);
    equal(prs.length, 1, "exactly one PR");
    equal(winner.result?.reason === "completed" && winner.result.pr, prs[0]?.url);
    if (originalPr) equal(prs[0]?.url, originalPr.url);
    const calls = await f.calls();
    if (prePush)
      ok(
        calls.some(
          (c) =>
            c.worker === replacement.config.name &&
            c.path.startsWith(prefix) &&
            c.method === "GET" &&
            archive(c.path) &&
            c.status === (mode === "archive-absent" ? 404 : 200),
        ),
        `${mode}: no authorized checkpoint read from origin`,
      );
    if (mode === "pushed") ok(hasPushRecord, "missing branch_pushed acknowledgement before PR creation");
    if (!prePush) {
      const handled = calls.filter((c) => c.path.startsWith(`/executions/${winner.id}/`) && c.status === 200);
      if (mode === "push-unreported")
        ok(
          handled.some((c) => c.path.endsWith("/branch-pushed")),
          "replacement did not report the unacknowledged push",
        );
      const verified = handled.findIndex((c) => c.path.endsWith("/published"));
      ok(
        verified >= 0 && verified < handled.findIndex((c) => c.path.endsWith("/result")),
        "replacement did not report verified PR before settling",
      );
      deepStrictEqual(JSON.parse(must(handled[verified], "verified PR report").body), { branch, commit: tip, pr: prs[0]?.url });
    }
  } finally {
    await replacement.dispose();
    await first.dispose();
  }
}
