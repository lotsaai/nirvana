import { rejects } from "node:assert/strict";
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
