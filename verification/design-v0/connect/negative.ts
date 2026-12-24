import { equal, rejects } from "node:assert/strict";
import { StateMismatchError } from "@firfi/quint-connect";
import { fixture } from "./fixture.ts";
import { replay } from "./ledger.ts";

// Exercise the comparison boundary without changing any Quint transition.
const target = fixture("lostFinishTest");
let injected = false;
await rejects(
  replay("lostFinishTest", async (input) => {
    const snapshot = await target(input);
    if (input.kind !== "Rpc" || input.op !== "Finish" || !input.delivered) return snapshot;
    injected = true;
    return { ...snapshot, settlements: 2n };
  }),
  (error) => injected && error instanceof StateMismatchError,
);
console.log("Connect detected a second settlement on the delivered retry");

const publication = fixture("publicationTest");
await rejects(
  replay("publicationTest", async (command) => {
    const snapshot = await publication(command);
    if (!snapshot.latest.published) return snapshot;
    return {
      ...snapshot,
      latest: { ...snapshot.latest, published: { ...snapshot.latest.published, pr: "https://example.org/repo/pull/2" } },
    };
  }),
  (error) => error instanceof StateMismatchError && error.stepIndex === 10,
);

const delayedStart = fixture("delayedStartTest");
await rejects(
  replay("delayedStartTest", async (command) => {
    const snapshot = await delayedStart(command);
    if (command.kind !== "Rpc" || command.op !== "Start") return snapshot;
    const { session: _lost, ...latest } = snapshot.latest;
    return { ...snapshot, latest };
  }),
  (error) => error instanceof StateMismatchError && error.stepIndex === 4,
);
console.log("Connect detected the wrong verified PR and a delayed start that was not recorded");

// A mismatch in one generated trace must not skip the resets of the others.
let resets = 0;
await rejects(
  replay("traffic", (command) => {
    equal(command.kind, "Reset");
    resets++;
    return { ...fixture("lostFinishTest")(command), settlements: 1n };
  }),
  (error) =>
    error instanceof AggregateError &&
    error.errors.length === 20 &&
    error.errors.every((failure) => failure instanceof Error && failure.cause instanceof StateMismatchError),
);
equal(resets, 20);
