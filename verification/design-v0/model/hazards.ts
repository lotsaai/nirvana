import { equal, ok } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const suites = [
  [
    "UploadWindow",
    "UploadWindow",
    [
      ["expiredStartTest", "io.phase == Idle, payload > 0, live(io)", "io.phase == Idle, payload > 0", "disabled"],
      ["directPutTest", "move({ ...io, phase: Staged })", "move({ ...io, phase: Staged, visible: io.body })"],
      ["takeoverTest", "live(io) and io.began >= io.since", "true"],
      ["overwriteTest", "else move({ ...io, phase: Refused })", "else move({ ...io, phase: Refused, visible: io.body })"],
      ["revivalTest", "live(io) and io.began >= io.since", "live(io)"],
      ["extendedTest", "io.began >= io.since", "io.began == io.now"],
    ],
  ],
  [
    "Supervisor",
    "Supervisor",
    [
      ["disconnectTest", "r.planned, r.confirmed,", "r.planned,", "disabled"],
      [
        "identityTest",
        "planned: false, checking: false, observed: 0,",
        "planned: false, reserved: false, checking: false, observed: 0,",
        "disabled",
      ],
      ["cancelTest", "if (r.stop == NoneYet) Hang else r.stop", "Hang"],
      ["reuseTest", "r.occupant == r.observed, ", "", "disabled"],
      ["cleanupTest", "workspace: not(ok)", "workspace: false"],
      ["questionTest", "not(r.reserved), not(r.asked)", "not(r.reserved)", "disabled"],
    ],
  ],
  [
    "Protocol",
    "Protocol",
    [
      ["ownershipTest", "a.owner == r.worker", "true"],
      ["socketTest", "not(r.socket)", "false"],
      ["refusalTest", "latest: { ...j.latest, deadline: due }", "comment: true, latest: { ...j.latest, deadline: due }"],
      ["admissionTest", "not(r.acceptedAgent)", "false"],
      ["confirmationTest", "publishing: true", "publishing: true, published: { branch: 1, commitId: 10, pr: 1 }"],
      [
        "phaseTest",
        "success(r.outcome) and (j.phase != Publishing or not(r.stored) or",
        "success(r.outcome) and j.phase == Publishing and (not(r.stored) or",
      ],
      [
        "storageTest",
        "success(r.outcome) and (j.phase != Publishing or not(r.stored) or",
        "success(r.outcome) and (j.phase != Publishing or",
      ],
      [
        "cancelTest",
        'j.phase == Running) decision("cancelling",Stop)',
        'j.phase == Running or j.phase == Publishing) decision("cancelling",Stop)',
      ],
      ["staleTest", "a.token != r.token or a.release != Live", "a.release != Live"],
      ["recoveryTest", "a.recovery.origin == r.eid", "true"],
      ["repeatTest", "a.result and report(r.op)", "a.result and r.op == Start"],
      ["conflictFinishTest", "r.op == Finish or sameContent(j,r)", "sameContent(j,r)"],
      ["unstartedPublishTest", 'if (a.publishing) decision("ok",Keep)', 'if (j.phase == Publishing) decision("ok",Keep)'],
      ["inventedAddressTest", "j.targetPr == 0 and d.pr != 0", "false"],
      ["unrecordedQuestionTest", "d.commitId != j.workspaceBase", "false"],
      ["earlyTest", 'r.op != Claim and gate(j,r) == "pass"', "r.op != Claim"],
      ["pushStorageTest", "j.phase != Publishing or not(r.stored) or (a.pushed", "j.phase != Publishing or (a.pushed"],
      ["pushConflictTest", "or (a.pushed != unpublished and r.confirmation != a.pushed)", ""],
      ["mismatchedVerificationTest", "a.pushed.commitId != r.confirmation.commitId or ", ""],
      ["unverifiedFinishTest", "(a.pushed != unpublished and a.published == unpublished)", "false"],
    ],
  ],
  [
    "Dispatch",
    "Dispatch",
    [
      ["heldOwnershipTest", "b.socket and ownsHeld(m,b)", "b.socket"],
      ["blockingTest", 'blocked: not(role.contains("light"))', "blocked: false"],
      ["tagsTest", " and matchTags(c.get(i),b)", ""],
      ["identifiersTest", "x.first+2*x.targets.filter(j => j < i).size()", "x.first"],
      [
        "freshRetryTest",
        "if (ok) selectJobs(c,m,b,n) else Set()",
        "if (not(ok)) Set() else {\n" +
          "      val cached = c.keys().filter(i => m.get(i).latest.owner == b.worker and active(m.get(i).latest,n))\n" +
          "      if (cached == Set()) selectJobs(c,m,b,n) else cached\n" +
          "    }",
      ],
    ],
  ],
  [
    "Pipeline",
    "Pipeline",
    [
      ["lateObjectTest", "w.io.authorised, mine,", "w.io.authorised,", "disabled"],
      [
        "offlineReportTest",
        'responsive: false, confirmed: false, wire: "idle"',
        'responsive: false, confirmed: false, pending: false, wire: "idle"',
      ],
      ["workerPushTest", "writer: w.worker", "writer: 0"],
      ["mergeResetTest", 'stage: "built", attempts: 0, checkpoint: false', 'stage: "built", checkpoint: false'],
      ["publicationRetriesTest", "retry == (w.attempts < 3)", "retry == (w.attempts < 4)"],
      [
        "pushReportOrderTest",
        'else if (w.stage == "pr" and w.changed and not(w.pushAck)) Pushed',
        'else if (w.stage == "pr" and w.changed and not(w.pushAck)) Published',
      ],
      ["lostGrantTest", 'wire: "claim", award: noAward, code: "", retries: conn.retries+1', "retries: conn.retries+1"],
      ["detectTest", 'stop: if (g.tools and n-g.toolSince >= idleLimit) "tool" else "hang"', 'stop: ""'],
      ["sessionIsolationTest", 'stage: "publisher", hasSession: false', 'stage: "publisher", hasSession: w.io.file'],
      ["omittedDiffTest", "diff: if (w.omitDiff) -1 else w.diff", "diff: w.diff"],
    ],
  ],
  [
    "Transport",
    "Transport",
    [
      ["backoffTest", "delay: wireState.delay*2", "delay: wireState.delay"],
      ["slowCheckpointTest", 'act("bytes",{ ...wire, deadline: wire.now+timeout })', 'act("bytes",wire)'],
      ["lostRequestTest", "pending: k == Report or k == File", "pending: true"],
    ],
  ],
  [
    "Connection",
    "Connection",
    [
      ["reconfirmTest", "due: client.held, replay: client.pending", "due: Set(), replay: client.pending"],
      ["epochTest", " and epoch == client.epoch", ""],
      ["claimFenceTest", "c.responsive and c.due.size() == 0", "c.responsive"],
    ],
  ],
  [
    "Question",
    "Questions",
    [
      ["singleReplyTest", "m == Reply and s.replies != 0", "false"],
      ["narrowTest", "childAgents: Set(q.harness)", "childAgents: Set(q.harness,2)"],
      ["atomicLinkTest", "link: rid", "link: 0"],
      ["requestScopeTest", "original.text == text", "true"],
    ],
  ],
  [
    "Registry",
    "Registry",
    [
      ["exclusiveTest", "p != 0 and not(absent(s.slots,p))", "false"],
      ["keyPriorityTest", "k != 0 and s.lookup.keys().contains(k)", "k != 0 and s.lookup.keys().contains(k) and absent(s.slots,p)"],
      ["changedTargetTest", "original.target == p", "true"],
    ],
  ],
  [
    "Resume",
    "Resume",
    [
      ["commitTest", "base: q.commitId", "base: local.tip"],
      ["checkpointIdentityTest", 'a.code == "ok" and files.keys().contains(eid)', "files.keys().contains(eid)"],
      ["answerOnceTest", "if (local.entries.select(e => e._1 == replyId).length() > 0)\n      local.entries else ", ""],
    ],
  ],
  [
    "Storage",
    "Transfer",
    [
      ["ackTest", "ack: true", "ack: true, object: false"],
      ["unstoredTest", "| Accept => ready(s)", "| Accept => s.ended"],
    ],
  ],
] as const;

const dir = mkdtempSync(join(tmpdir(), "nirvana-hazards-"));
const source = (name: string) => Bun.file(join(import.meta.dir, `${name}.qnt`)).text();
const args = ["quint", "test", "Hazard.qnt", "--backend", "typescript", "--seed", "0xbad", "--max-samples", "1"];
function test(suite: string, name?: string) {
  const command = [...args, "--main", `${suite}Hazard`, ...(name ? ["--match", `^${name}$`] : [])];
  const result = Bun.spawnSync(command, { cwd: dir });
  const diagnostic = `${result.stdout.toString()}${result.stderr.toString()}`;
  return { exit: result.exitCode, diagnostic };
}

try {
  // All imports resolve inside the scratch copy; only production transitions are mutated.
  const files = ["Ledger", "Journey", "Runtime", "Timer", "Storage", ...suites.map(([, file]) => file)];
  const originals = new Map(
    await Promise.all(
      files.map(async (file) => {
        const text = await source(file);
        await Bun.write(join(dir, `${file}.qnt`), text);
        return [file, text] as const;
      }),
    ),
  );
  // Compile only the selected fixture module and its imports per mutant.
  const fixtures = (await source("Hazard")).split(/(?=^module )/mu);
  const moduleText = (name: string) => {
    const fixture = fixtures.find((text) => text.startsWith(`module ${name} {`));
    ok(fixture, `Missing fixture module ${name}`);
    return fixture;
  };
  for (const [suite, file, faults] of suites) {
    const helpers = suite === "Dispatch" ? moduleText("HazardOrders") : "";
    await Bun.write(join(dir, "Hazard.qnt"), helpers + moduleText(`${suite}Hazard`));
    const baseline = test(suite);
    equal(baseline.exit, 0, baseline.diagnostic);
    const path = join(dir, `${file}.qnt`);
    const original = originals.get(file);
    ok(original !== undefined, `Missing model ${file}`);
    for (const [name, before, after, guard] of faults) {
      const label = `${suite}Hazard.${name}`;
      ok(baseline.diagnostic.includes(`${name} passed`), `baseline missing ${label}\n${baseline.diagnostic}`);
      equal(original.split(before).length, 2, `mutant anchor drift: ${label}`);
      ok(before !== after, `ineffective mutation: ${label}`);
      await Bun.write(path, original.replace(before, after));
      const { exit, diagnostic } = test(suite, name);
      // A final .fail() returns false precisely when the forbidden step runs.
      const expected = guard === "disabled" ? `[QNT511]: Test ${name} returned false` : "[QNT508]: Expect condition does not hold true";
      ok(
        exit === 1 && diagnostic.includes(`${name} failed after`) && diagnostic.includes(expected),
        `${label} did not reject mutant with expected assertion failure:\n${diagnostic}`,
      );
      console.log(`PASS model mutant rejected by ${label}`);
    }
    await Bun.write(path, original);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
