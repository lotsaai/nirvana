import { commitId, encodeDef, parseCheckpointResult } from "@nirvana/wire";
import { type Content, contentOf } from "../../lib/content.ts";
import { readTar, writeTar } from "../../lib/tar.ts";
import { compress, decompress } from "../../lib/zstd.ts";
import type { Checkpoint, StoredCheckpoint } from "./types.ts";

const TRANSCRIPT = "transcript/";
const RESULT = "result.json";
const WORK = "workspace.bundle";

/** The archive of a checkpoint (docs/design/wire-v0.md, 7), which is made anew each time that it is read. */
export function packCheckpoint({ base, transcript, result, work }: Checkpoint, frameSize?: number): Content {
  if ((result === null) !== (work === null)) throw new Error("a checkpoint has a result and its work, or neither");
  const text = (value: string): Content => contentOf(new TextEncoder().encode(value));
  const files: (readonly [string, Content])[] = [["base", text(base)]];
  for (const { path, content } of transcript) files.push([`${TRANSCRIPT}${path}`, content]);
  if (result) files.push([RESULT, text(encodeDef("CheckpointResult", result))]);
  if (work) files.push([WORK, work]);
  return { open: () => compress(writeTar(files), frameSize) };
}

/** Reads the archive once to its end, and checks it. */
export async function unpackCheckpoint(archive: Content): Promise<StoredCheckpoint> {
  const texts = new Map<string, string>();
  let hasWork = false;
  for await (const { path, parts } of readTar(decompress(archive.open()))) {
    if (path === "base" || path === RESULT) texts.set(path, Buffer.concat(await Array.fromAsync(parts)).toString());
    hasWork ||= path === WORK;
  }
  const base = texts.get("base");
  const result = texts.get(RESULT);
  if (base === undefined) throw new Error("the checkpoint has no base");
  if ((result === undefined) === hasWork) throw new Error("the checkpoint has a result or its work, and not the other");
  const work: Content = {
    async *open() {
      for await (const { path, parts } of readTar(decompress(archive.open()))) {
        if (path !== WORK) continue;
        yield* parts;
        return;
      }
    },
  };
  return {
    base: commitId(base),
    async *transcript() {
      for await (const { path, parts } of readTar(decompress(archive.open()))) {
        if (path.startsWith(TRANSCRIPT)) yield { path: path.slice(TRANSCRIPT.length), parts };
      }
    },
    result: result === undefined ? null : parseCheckpointResult(result),
    work: hasWork ? work : null,
  };
}
