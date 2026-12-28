import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import { commitId, encodeDef, parseCheckpointResult } from "@nirvana/wire";
import { extractTar } from "../../lib/tar.ts";
import type { Checkpoint } from "./types.ts";

const TRANSCRIPT = "transcript";

/** Reads the files as it writes the archive, so none of them has to fit in memory. */
export async function writeArchive({ transcript, base, result, bundle }: Checkpoint, archive: string): Promise<void> {
  const entries: Record<string, string | Blob> = { base };
  for (const [path, file] of transcript) entries[`${TRANSCRIPT}/${path}`] = Bun.file(file);
  if (result) entries["result.json"] = encodeDef("CheckpointResult", result);
  if (bundle !== null) entries["workspace.bundle"] = Bun.file(bundle);
  const tar = `${archive}.tar`;
  await mkdir(dirname(archive), { recursive: true });
  await Bun.write(tar, new Bun.Archive(entries));
  await pipeline(createReadStream(tar), createZstdCompress(), createWriteStream(archive));
  await rm(tar);
}

/** Unpacks the archive into a folder, out of which the paths in it cannot lead. No file in it has to fit in memory. */
export async function readArchive(archive: string, folder: string): Promise<Checkpoint> {
  await pipeline(createReadStream(archive), createZstdDecompress(), (tar: AsyncIterable<Uint8Array>) => extractTar(tar, folder));
  const [base, result, bundle] = [join(folder, "base"), join(folder, "result.json"), join(folder, "workspace.bundle")];
  if (!existsSync(base)) throw new Error("the checkpoint has no base");
  return {
    transcript: await readTranscript(join(folder, TRANSCRIPT)),
    base: commitId(await Bun.file(base).text()),
    result: existsSync(result) ? parseCheckpointResult(await Bun.file(result).text()) : null,
    bundle: existsSync(bundle) ? bundle : null,
  };
}

/** Empty when there is no such folder: an agent does not have to save its session. */
export async function readTranscript(folder: string): Promise<Checkpoint["transcript"]> {
  if (!existsSync(folder)) return new Map();
  const paths = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: folder, dot: true }));
  return new Map(paths.map((path) => [path.replaceAll("\\", "/"), join(folder, path)]));
}

/** Moves the files of a transcript into a session folder. */
export async function writeTranscript(folder: string, transcript: Checkpoint["transcript"]): Promise<void> {
  for (const [path, file] of transcript) {
    const target = join(folder, path);
    await mkdir(dirname(target), { recursive: true });
    await rename(file, target);
  }
}
