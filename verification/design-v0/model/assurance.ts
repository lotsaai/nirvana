import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ok } from "node:assert/strict";

const read = (file: string) => readFileSync(join(import.meta.dir, file), "utf8");
const checks = read("check");
const obligations = new Map<string, Set<string>>();
for (const [, module, file, names] of checks.matchAll(/^ {2}proof (\w+) (\w+) (.+)$/gmu)) {
  ok(module && file && names);
  const proof = read(`${file}.lean`);
  ok(proof.includes(`quint_module "${module}.qnt"`), `wrong proof module: ${file}`);
  const requested = names.split(/[ ,]/u).filter((word) => word !== "--temporal");
  for (const name of requested) {
    ok(proof.includes(`#print axioms ${name}_holds`), `missing kernel audit for ${module}.${name}`);
    ok(new RegExp(`theorem ${name}_holds : holds(?:_temporal)?% (?:${name}\\b|«${name}»)`, "u").test(proof), `missing ${module}.${name}`);
  }
  obligations.set(module, new Set([...(obligations.get(module) ?? []), ...requested]));
}
ok(obligations.size > 0 && !checks.includes("--trust-smt"), "missing proof suite or trusted solver");
const missing: string[] = [];
for (const name of readdirSync(import.meta.dir)) {
  if (name.endsWith(".lean")) {
    const lean = read(name);
    ok(!/\b(?:sorry|admit|axiom|unsafe|native_decide|implemented_by|extern|sorryAx)\b/u.test(lean), `untrusted proof input ${name}`);
  }
  if (!name.endsWith(".qnt")) continue;
  const spec = read(name);
  ok(!/\bassume\b/u.test(spec.replaceAll(/\/\/[^\n]*/gu, "")), `unreviewed assumption ${name}`);
  const module = name.slice(0, -4);
  for (const [, prop] of spec.matchAll(/^\s*invariant\s+(\w+)/gmu)) {
    if (prop && !obligations.get(module)?.has(prop)) missing.push(`${module}.${prop}`);
  }
}
if (process.argv[2] !== "hygiene") {
  // Properties originally expressed with `val` are still obligations, not optional diagnostics.
  const required: Record<string, string> = {
    Ledger:
      "holderWrites pushRecordOnly replaySafe noEarlyExpiry renewOnly cancelExpiry counted rest publishedRest successRequiresPublication latestTranscript",
    Dispatch: "ordered awards headDecision headAward heavyProgress releasedSlotsProgress allocationCursor",
    Questions: "inherited keyed",
    Registry: "keyFirst namesConflict freshOrder",
    Connection: "preservesPending throttled quietCP noEarlySlot cancelAll",
    Presence: "newestOnly retryBound",
    Joined: "coherent renewBound",
    Crew: "accounted crewSafe",
    Journal: "isolated writeAhead crashSafe sweepTags leaderIdentity resumedHang",
    Supervisor: "oneChild launchAuthority signalIdentity cancellation questionRecovery cleanupOrder",
    UploadWindow: "admission uninterrupted privateStaging stableHandoff receiptSound",
    Transport: "payloadImmutable bounded noProbe abandonedOnlyAfterRetries noAcquisitionReplay",
    Resume: "freshAttempts readAuth sameSession once continues",
    Pipeline:
      "pushedByWorker publishResult lifetimeSafe sameFetch completionBound noChangePR uploadConsistent checkpointFence uploadInterval replayEffect storageProjection objectStored takeoverData rerunOnlyIfUnavailable noDuplicate quietWorkspace safeSignals attemptLimit reportOrder durable confirmedOnForge noStall sixFailures publicationFence lateCancel boundPublication opensForChanges",
  };
  for (const [module, names] of Object.entries(required)) {
    for (const prop of names.split(/[ ,]/u)) if (!obligations.get(module)?.has(prop)) missing.push(`${module}.${prop}`);
  }
  const decisions = new Set([
    "cancellation",
    "push-window",
    "recovery-output",
    "recovery-wire",
    "active-refusal",
    "acquisition",
    "early-finish",
    "worker-capacity",
  ]);
  const rows = read("../evidence/findings.md").split("## Blocking decisions\n")[1]?.trim().split("\n").slice(2);
  ok(rows?.length, "missing decision register");
  for (const row of rows) {
    const [, id, status, reason] = row.split("|").map((item) => item.trim());
    ok(id && reason && decisions.delete(id), `invalid decision: ${row}`);
    if (status !== "resolved") missing.push(`design.${id}: ${reason}`);
  }
  ok(decisions.size === 0, `missing design decisions: ${[...decisions]}`);
}
for (const name of new Set(missing)) console.error(`UNVERIFIED ${name}`);
if (missing.length) process.exitCode = 1;
else
  console.log(
    `PASS proof inputs and inventory: ${[...obligations.values()].reduce((n, group) => n + group.size, 0)} registered obligations`,
  );
