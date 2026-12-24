import { expect, test } from "bun:test";
import { brand } from "../../../test/helpers.ts";
import { packCheckpoint, unpackCheckpoint, type Checkpoint } from "./index.ts";

const checkpoint = (diff: Uint8Array | null): Checkpoint => ({
  transcript: { "s.jsonl": "{}\n", [`${"d".repeat(120)}/${"e".repeat(120)}.jsonl`]: "deep\n" },
  base: brand("a".repeat(40)),
  result: {
    agent: "pi",
    agent_session_id: brand("s"),
    end: { kind: "completed", summary: "done", usage: { input_tokens: 1, output_tokens: 2 } },
  },
  diff,
});

test("a diff is kept when the archive fits, and left out as a whole when it does not", async () => {
  const small = checkpoint(new Uint8Array([0, 255, 1, 128]));
  expect(await unpackCheckpoint(await packCheckpoint(small, 10_000))).toEqual(small);
  const large = await packCheckpoint(checkpoint(crypto.getRandomValues(new Uint8Array(20_000))), 10_000);
  expect(large.byteLength).toBeLessThan(10_000);
  expect(await unpackCheckpoint(large)).toEqual(checkpoint(null));
  // Nothing has changed is not the same as a diff that was left out.
  expect((await unpackCheckpoint(await packCheckpoint(checkpoint(new Uint8Array()), 10_000))).diff).toEqual(new Uint8Array());
});
