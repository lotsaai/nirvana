import { Readable } from "node:stream";
import { createZstdDecompress, zstdCompressSync } from "node:zlib";

/** How much is compressed at a time, and held in memory. */
const FRAME = 1024 ** 2;

/** Compresses as it goes. Each frame stands alone, and a zstd stream is one or more of them (RFC 8878, 3). */
export async function* compress(chunks: AsyncIterable<Uint8Array>, frameSize = FRAME): AsyncGenerator<Uint8Array> {
  if (!Number.isSafeInteger(frameSize) || frameSize < 1) throw new RangeError("invalid zstd frame size");
  let held: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunks) {
    for (let rest = chunk; rest.length > 0;) {
      const part = rest.subarray(0, frameSize - size);
      held.push(part);
      size += part.length;
      rest = rest.subarray(part.length);
      if (size < frameSize) continue;
      yield zstdCompressSync(Buffer.concat(held));
      held = [];
      size = 0;
    }
  }
  if (size > 0) yield zstdCompressSync(Buffer.concat(held));
}

/** Decompresses as it arrives. Whoever ends that early closes the source too. */
export async function* decompress(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array> {
  const compressed = Readable.from(chunks);
  const plain = compressed.pipe(createZstdDecompress());
  compressed.on("error", (error) => plain.destroy(error));
  try {
    yield* plain;
  } finally {
    compressed.destroy();
    plain.destroy();
  }
}
