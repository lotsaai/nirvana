import { expect, test } from "bun:test";
import { commitId } from "@nirvana/wire";
import type { CheckpointResult } from "@nirvana/wire";
import { unpackCheckpoint as decodeIndependently } from "../../../verification/src/checkpoint.ts";
import { packCheckpoint, unpackCheckpoint } from "../src/features/checkpoints";
import { type Content, contentOf } from "../src/lib/content.ts";
import { writeTar } from "../src/lib/tar.ts";

const FRAME = 8192;
const BASE = commitId("a".repeat(40));
const RESULT: CheckpointResult = {
  agent: "pi",
  agent_session_id: "session",
  end: { kind: "completed", summary: "done", usage: { input_tokens: 1, output_tokens: 2 } },
};
const PATH = `${"p".repeat(90)}/${"f".repeat(120)}-é.jsonl`;

/** Bytes that do not repeat with any frame, block or chunk. */
const bytesOf = (length: number): Uint8Array =>
  Uint8Array.from({ length }, (_, index) => (index * 31 + (index >> 8) * 17 + (index >> 16)) & 255);
const read = async (content: Content): Promise<Uint8Array> => new Uint8Array(Buffer.concat(await Array.fromAsync(content.open())));

/** The archive with this work, as the frames that it is written in. */
async function framesOf(work: Content) {
  const session = bytesOf(50);
  const archive = packCheckpoint({ base: BASE, transcript: [{ path: PATH, content: contentOf(session) }], result: RESULT, work }, FRAME);
  const frames = await Promise.all((await Array.fromAsync(archive.open())).map((frame) => Bun.zstdDecompress(frame)));
  return { session, archive, frames };
}

// Where the work ends, from the end of the first frame.
test.each([-1, 0, 1, 2 * FRAME + 77])("both decoders read work that ends %d bytes from the first frame", async (distance) => {
  // An archive without work has the same before it, and two empty blocks after it.
  const start = Buffer.concat((await framesOf(contentOf())).frames).length - 1024;
  const work = bytesOf(FRAME - start + distance);
  const chunks = [work.subarray(0, 7), work.subarray(7, 700), work.subarray(700)];
  const { session, archive, frames } = await framesOf(contentOf(...chunks));
  expect(frames.length).toBeGreaterThan(1);
  expect(frames.slice(0, -1).every(({ length }) => length === FRAME)).toBe(true);
  expect(
    Buffer.concat(frames)
      .subarray(start, FRAME + distance)
      .equals(work),
  ).toBe(true);

  const theirs = await decodeIndependently(await read(archive));
  expect(theirs).toMatchObject({ base: BASE, result: RESULT, bundle: { kind: "present" } });
  expect(theirs.bundle.kind === "present" && Buffer.from(theirs.bundle.bytes).equals(work)).toBe(true);
  expect(theirs.transcript).toEqual(new Map([[PATH, session]]));

  const ours = await unpackCheckpoint(archive);
  expect(ours).toMatchObject({ base: BASE, result: RESULT });
  if (!ours.work) throw new Error("expected work");
  // Twice, because each reader starts at the first byte.
  for (let time = 0; time < 2; time += 1) expect(Buffer.from(await read(ours.work)).equals(work)).toBe(true);
  const files = [];
  for await (const { path, parts } of ours.transcript()) files.push([path, new Uint8Array(Buffer.concat(await Array.fromAsync(parts)))]);
  expect<object>(files).toEqual([[PATH, session]]);
});

test("an archive is closed when its reader stops early", async () => {
  const work = contentOf(bytesOf(3 * FRAME));
  const archive = await read(packCheckpoint({ base: BASE, transcript: [], result: RESULT, work }, FRAME));
  let [opened, closed] = [0, 0];
  const bothClosed = Promise.withResolvers<null>();
  const counted: Content = {
    async *open() {
      opened += 1;
      try {
        for (let start = 0; start < archive.length; start += 1000) yield archive.subarray(start, start + 1000);
      } finally {
        closed += 1;
        if (closed === 2) bothClosed.resolve(null);
      }
    },
  };
  const stored = await unpackCheckpoint(counted);
  if (!stored.work) throw new Error("expected work");
  for await (const _chunk of stored.work.open()) break;
  await bothClosed.promise;
  expect([opened, closed]).toEqual([2, 2]);
});

test("a result without its work is refused, and work without its result", async () => {
  const text = (value: string) => contentOf(new TextEncoder().encode(value));
  const files = { "result.json": JSON.stringify(RESULT), "workspace.bundle": "" };
  for (const [path, value] of Object.entries(files)) {
    const compressed: Content = {
      async *open() {
        yield await Bun.zstdCompress(
          Buffer.concat(
            await Array.fromAsync(
              writeTar([
                ["base", text(BASE)],
                [path, text(value)],
              ]),
            ),
          ),
        );
      },
    };
    await expect(unpackCheckpoint(compressed)).rejects.toThrow("not the other");
  }
  expect(() => packCheckpoint({ base: BASE, transcript: [], result: RESULT, work: null })).toThrow("or neither");
});

test("a transcript-only checkpoint has neither result nor bundle", async () => {
  const archive = packCheckpoint({
    base: BASE,
    transcript: [{ path: PATH, content: contentOf(Buffer.from("session")) }],
    result: null,
    work: null,
  });
  const decoded = await unpackCheckpoint(archive);
  expect(decoded).toMatchObject({ base: BASE, result: null, work: null });
  const files = [];
  for await (const { path, parts } of decoded.transcript()) files.push([path, Buffer.concat(await Array.fromAsync(parts)).toString()]);
  expect(files).toEqual([[PATH, "session"]]);
  expect(await decodeIndependently(await read(archive))).toMatchObject({ result: null, bundle: { kind: "absent" } });
});

test("empty work is present and distinct from a missing bundle", async () => {
  const { archive } = await framesOf(contentOf());
  const decoded = await unpackCheckpoint(archive);
  expect(decoded.result).toEqual(RESULT);
  if (!decoded.work) throw new Error("missing empty bundle");
  expect(await read(decoded.work)).toHaveLength(0);
});

test("a valid tar without a base is refused", async () => {
  const tar = Buffer.concat(await Array.fromAsync(writeTar([["transcript/file", contentOf(Buffer.from("x"))]])));
  await expect(unpackCheckpoint(contentOf(await Bun.zstdCompress(tar)))).rejects.toThrow("no base");
});
