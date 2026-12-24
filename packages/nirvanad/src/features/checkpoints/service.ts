import { Readable, pipeline } from "node:stream";
import { createZstdCompress, createZstdDecompress } from "node:zlib";
import type { ReadableStream as CloudflareStream } from "@cloudflare/workers-types";
import { status } from "elysia";
import type { StoredCheckpoint } from "./types.ts";

// One stream at run time, declared by Cloudflare, Bun and Node: these functions are the only crossings.
export const toCloudflare = (stream: ReadableStream) => stream as object as CloudflareStream;
const fromCloudflare = (stream: CloudflareStream) => stream as object as ReadableStream;
const toNode = (stream: CloudflareStream) => Readable.fromWeb(stream as object as Parameters<typeof Readable.fromWeb>[0]);
const fromNode = (stream: Readable) => Readable.toWeb(stream) as object as ReadableStream;

const BLOCK = 512;
const SESSION_FILES = "transcript/";

/**
 * The session files of a checkpoint, read from its tar archive as it arrives: a line that names a file, then its lines.
 * An archive does not fit in the memory of a Cloudflare Worker.
 */
export async function* sessionLines(archive: AsyncIterable<Buffer>): AsyncGenerator<Buffer | string> {
  const chunks = archive[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  async function next(limit: number): Promise<Buffer> {
    while (rest.length === 0) {
      const chunk = await chunks.next();
      if (chunk.done) throw new Error("the checkpoint ends too early");
      rest = Buffer.from(chunk.value);
    }
    const part = rest.subarray(0, limit);
    rest = rest.subarray(limit);
    return part;
  }
  async function* content(size: number): AsyncGenerator<Buffer> {
    for (let left = size; left > 0;) {
      const part = await next(left);
      left -= part.length;
      yield part;
    }
  }
  const read = async (size: number) => Buffer.concat(await Array.fromAsync(content(size)));

  let longName: string | undefined;
  for (;;) {
    const header = await read(BLOCK);
    const field = (start: number, end: number) => header.toString("utf8", start, end).replace(/\0.*$/su, "");
    const name = field(0, 100);
    if (name === "") return; // an archive ends with empty blocks
    const size = Number.parseInt(field(124, 136), 8);
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (field(156, 157) === "x") {
      // The extended header of the next entry, whose name does not fit in its own.
      longName = /^\d+ path=(.*)$/mu.exec((await read(size)).toString("utf8"))?.[1];
      await read(padding);
      continue;
    }
    const prefix = field(345, 500);
    const path = longName ?? (prefix === "" ? name : `${prefix}/${name}`);
    longName = undefined;
    const isSessionFile = path.startsWith(SESSION_FILES);
    if (isSessionFile) yield `${JSON.stringify({ nirvana_file: path.slice(SESSION_FILES.length) })}\n`;
    let last: number | undefined;
    for await (const part of content(size)) {
      if (isSessionFile) yield part;
      last = part.at(-1);
    }
    if (isSessionFile && last !== undefined && last !== 10) yield "\n";
    await read(padding);
  }
}

// These throw their 404: Elysia types a handler that returns a raw `Response` only if it returns nothing else.

export function checkpointResponse({ body }: StoredCheckpoint): Response {
  if (body === null) throw status(404, { error: "no such checkpoint" });
  return new Response(fromCloudflare(body), { headers: { "content-type": "application/octet-stream" } });
}

/** The transcript in a checkpoint. */
export function transcriptResponse({ body }: StoredCheckpoint): Response {
  if (body === null) throw status(404, { error: "no such transcript" });
  const packed = pipeline(toNode(body), createZstdDecompress(), sessionLines, createZstdCompress(), (error) => {
    if (error) console.error(error);
  });
  return new Response(fromNode(packed), { headers: { "content-type": "application/octet-stream" } });
}
