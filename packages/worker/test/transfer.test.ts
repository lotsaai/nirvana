import { expect, test } from "bun:test";
import { compress, decompress } from "../src/lib/zstd.ts";

test("a full frame reaches the consumer before the producer finishes", async () => {
  let finished = false;
  async function* source() {
    yield Uint8Array.of(1, 2);
    yield Uint8Array.of(3, 4, 5);
    finished = true;
  }
  const frames = compress(source(), 4);
  const first = await frames.next();
  expect(finished).toBe(false);
  if (first.done) throw new Error("missing first frame");
  expect(Bun.zstdDecompressSync(first.value)).toEqual(Buffer.from([1, 2, 3, 4]));
  const remaining = await Array.fromAsync(decompress(frames));
  expect(Buffer.concat(remaining)).toEqual(Buffer.from([5]));
  expect(finished).toBe(true);
});
