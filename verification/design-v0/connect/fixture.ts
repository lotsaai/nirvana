import { deepStrictEqual } from "node:assert/strict";
import type { Command, Lease, Observation, Scenario, Target } from "./ledger.ts";

// Fixed transcripts exercise the adapter without implementing the lease protocol.
type Entry = readonly [Command, Observation];
const empty: Lease = { owner: 0n, token: 0n, eid: 0n, deadline: 0n, release: "Aborted" };
const a: Lease = { owner: 1n, token: 2n, eid: 3n, deadline: 2n, release: "Live" };
const b: Lease = { owner: 2n, token: 4n, eid: 5n, deadline: 4n, release: "Live" };
const reset: Observation = {
  now: 0n,
  code: "init",
  received: false,
  phase: "Queued",
  latest: empty,
  prior: [],
  settlements: 0n,
  checkpoints: [],
};
const leased = { ...reset, phase: "Leased", latest: a, code: "granted", received: true };
const started = { ...a, session: { agent: "pi", id: "session" } };
const running = { ...leased, phase: "Running", code: "ok", latest: started };
const renewed = { ...running, now: 2n, latest: { ...started, deadline: 4n }, code: "renewed" };
const taken = { ...leased, now: 2n, latest: b, prior: [{ ...started, release: "Reassigned" }] };
const stale = { ...taken, code: "stale_lease" };
const done = { ...leased, code: "ok", phase: "Ended(Failed)", latest: { ...a, release: "Finished", result: "Failed" }, settlements: 1n };

const claim: readonly Entry[] = [
  [{ kind: "Reset" }, reset],
  [{ kind: "Rpc", op: "Claim", worker: 1n, token: 0n, delivered: true, variant: "" }, leased],
];
const holder = { kind: "Rpc", worker: 1n, token: 2n, delivered: true, variant: "" } as const;
const compete: Command = { kind: "Rpc", op: "Claim", worker: 2n, token: 0n, delivered: true, variant: "" };
const deadline: readonly Entry[] = [
  ...claim,
  [{ ...holder, op: "Start" }, running],
  [{ kind: "Tick" }, { ...running, now: 1n, code: "tick", received: false }],
  [{ kind: "Tick" }, { ...running, now: 2n, code: "tick", received: false }],
];
const publishing = { ...running, now: 2n, phase: "Publishing", latest: { ...started, deadline: 4n, publishing: true as const } };
const uploaded = { ...publishing, checkpoints: [3n] };
const branch = { branch: "b", commit: "b".repeat(40) };
const pushed = { ...uploaded, now: 3n, latest: { ...uploaded.latest, deadline: 5n, pushed: branch } };
const published = { ...pushed, latest: { ...pushed.latest, published: { ...branch, pr: "https://example.org/repo/pull/1" } } };
const cancelling = { ...leased, phase: "Cancelling", code: "cancelling" };
const delayed = { ...cancelling, now: 1n, latest: { ...started, deadline: 3n } };

type FixtureScenario = Scenario | "publicationTest" | "delayedStartTest";

const scripts: Record<FixtureScenario, readonly Entry[]> = {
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
  publicationTest: [
    ...claim,
    [{ kind: "Tick" }, { ...leased, now: 1n, code: "tick", received: false }],
    [
      { ...holder, op: "Start" },
      { ...running, now: 1n, latest: { ...started, deadline: 3n } },
    ],
    [{ kind: "Tick" }, { ...running, now: 2n, code: "tick", received: false, latest: { ...started, deadline: 3n } }],
    [{ ...holder, op: "Publish" }, publishing],
    [{ ...holder, op: "Upload" }, uploaded],
    [{ kind: "Tick" }, { ...uploaded, now: 3n, code: "tick", received: false }],
    [
      { ...holder, op: "Pushed", delivered: false },
      { ...pushed, received: false },
    ],
    [{ ...holder, op: "Pushed" }, pushed],
    [
      { ...holder, op: "Published", delivered: false },
      { ...published, received: false },
    ],
    [{ ...holder, op: "Published" }, published],
  ],
  delayedStartTest: [
    ...claim,
    [{ ...holder, op: "Cancel" }, cancelling],
    [{ kind: "Tick" }, { ...cancelling, now: 1n, code: "tick", received: false }],
    [{ ...holder, op: "Start" }, delayed],
    [
      { ...holder, op: "Publish" },
      { ...delayed, phase: "Publishing", code: "ok", latest: { ...delayed.latest, publishing: true } },
    ],
  ],
};
export function fixture(test: FixtureScenario): Target {
  let index = 0;
  return (command) => {
    if (command.kind === "Reset" && index === scripts[test].length) index = 0;
    const entry = scripts[test][index++];
    if (!entry) throw new Error(`Unexpected extra command in ${test}`);
    deepStrictEqual(command, entry[0]);
    return entry[1];
  };
}
