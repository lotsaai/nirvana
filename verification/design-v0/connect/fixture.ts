import { deepStrictEqual } from "node:assert/strict";
import type { Command, Lease, Observation, Scenario, Target } from "./ledger.ts";

// Fixed transcripts exercise the adapter without implementing the lease protocol.
type Entry = readonly [Command, Observation];
const empty: Lease = { owner: 0n, token: 0n, eid: 0n, deadline: 0n, release: "Aborted" };
const a: Lease = { owner: 1n, token: 2n, eid: 3n, deadline: 2n, release: "Live" };
const b: Lease = { owner: 2n, token: 4n, eid: 5n, deadline: 4n, release: "Live" };
const reset: Observation = { now: 0n, code: "init", received: false, phase: "Queued", latest: empty, prior: [], settlements: 0n };
const leased = { ...reset, phase: "Leased", latest: a, code: "granted", received: true };
const running = { ...leased, phase: "Running", code: "ok" };
const renewed = { ...running, now: 2n, latest: { ...a, deadline: 4n }, code: "renewed" };
const taken = { ...leased, now: 2n, latest: b, prior: [{ ...a, release: "Reassigned" }] };
const stale = { ...taken, code: "stale_lease" };
const done = { ...leased, code: "ok", phase: "Ended(Failed)", latest: { ...a, release: "Finished" }, settlements: 1n };

const claim: readonly Entry[] = [
  [{ kind: "Reset" }, reset],
  [{ kind: "Rpc", op: "Claim", worker: 1n, token: 0n, delivered: true }, leased],
];
const holder = { kind: "Rpc", worker: 1n, token: 2n, delivered: true } as const;
const compete: Command = { kind: "Rpc", op: "Claim", worker: 2n, token: 0n, delivered: true };
const deadline: readonly Entry[] = [
  ...claim,
  [{ ...holder, op: "Start" }, running],
  [{ kind: "Tick" }, { ...running, now: 1n, code: "tick", received: false }],
  [{ kind: "Tick" }, { ...running, now: 2n, code: "tick", received: false }],
];
const scripts: Record<Scenario, readonly Entry[]> = {
  renewFirstTest: [...deadline, [{ ...holder, op: "Renew" }, renewed], [compete, { ...renewed, code: "empty" }]],
  claimFirstTest: [...deadline, [compete, taken], [{ ...holder, op: "Renew" }, stale], [{ ...holder, op: "Finish" }, stale]],
  lostFinishTest: [
    ...claim,
    [
      { ...holder, op: "Finish", delivered: false },
      { ...done, received: false },
    ],
    [{ ...holder, op: "Finish" }, done],
  ],
};
export function fixture(test: Scenario): Target {
  let index = 0;
  return (command) => {
    const entry = scripts[test][index++];
    if (!entry) throw new Error(`Unexpected extra command in ${test}`);
    deepStrictEqual(command, entry[0]);
    return entry[1];
  };
}
