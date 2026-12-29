import type { Content } from "./content.ts";

const BLOCK = 512;
/** Far more than a path takes. What extends a header is held in memory, other than a file. */
const MAX_EXTENSION = 1024 ** 2;
/** The largest size that a header has room for. */
const MAX_HEADER_SIZE = 8 ** 11 - 1;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

/** Reads parts of any length from chunks of any length. */
class ChunkReader {
  readonly #chunks: AsyncIterator<Uint8Array>;
  #rest: Uint8Array = new Uint8Array();

  constructor(chunks: AsyncIterable<Uint8Array>) {
    this.#chunks = chunks[Symbol.asyncIterator]();
  }

  /** The next bytes, as they arrive. */
  async *take(length: number): AsyncGenerator<Uint8Array> {
    for (let left = length; left > 0;) {
      if (this.#rest.length === 0 && !(await this.#advance())) throw new Error("the archive is cut off");
      const part = this.#rest.subarray(0, left);
      this.#rest = this.#rest.subarray(part.length);
      left -= part.length;
      yield part;
    }
  }

  async read(length: number): Promise<Uint8Array> {
    return Buffer.concat(await Array.fromAsync(this.take(length)));
  }

  /** Ends the source, wherever the reader has got to. */
  async close(): Promise<void> {
    await this.#chunks.return?.();
  }

  /** Reads to the end, where the decompression checks its own sum. */
  async drain(): Promise<void> {
    while (await this.#advance());
  }

  async #advance(): Promise<boolean> {
    const next = await this.#chunks.next();
    if (next.done) return false;
    this.#rest = next.value;
    return true;
  }
}

/** A text field, which ends at its first NUL. */
function textOf(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return utf8.decode(end === -1 ? field : field.subarray(0, end));
}

function numberOf(digits: string, radix: 8 | 10): number {
  const number = (radix === 8 ? /^[0-7]+$/u : /^[0-9]+$/u).test(digits) ? Number.parseInt(digits, radix) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`the archive has an invalid number: ${JSON.stringify(digits)}`);
  return number;
}

const octal = (header: Uint8Array, start: number, length: number): number => numberOf(textOf(header, start, length).trim(), 8);

/** It counts its own field as eight spaces. */
const sumOf = (header: Uint8Array): number => header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);

function headerPath(header: Uint8Array): string {
  const name = textOf(header, 0, 100);
  // Only POSIX ustar ("ustar" NUL) has a prefix. GNU ("ustar ") has times in that place.
  const isUstar = textOf(header, 257, 6) === "ustar" && header[262] === 0;
  const prefix = isUstar ? textOf(header, 345, 155) : "";
  return prefix === "" ? name : `${prefix}/${name}`;
}

/** The records of a pax header: `<length> <key>=<value>\n`, where the length counts the whole record in bytes. */
function paxRecords(data: Uint8Array): Map<string, string> {
  const records = new Map<string, string>();
  for (let rest = data; rest.length > 0;) {
    const space = Math.max(rest.indexOf(32), 0);
    const length = numberOf(utf8.decode(rest.subarray(0, space)), 10);
    const record = utf8.decode(rest.subarray(space + 1, length));
    const equals = record.indexOf("=");
    if (length > rest.length || equals === -1 || !record.endsWith("\n")) throw new Error("the archive has an invalid pax record");
    records.set(record.slice(0, equals), record.slice(equals + 1, -1));
    rest = rest.subarray(length);
  }
  return records;
}

function requireSafe(path: string): void {
  if (path.includes("\\") || path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`the archive has an unsafe path: ${JSON.stringify(path)}`);
  }
}

export interface TarFile {
  readonly path: string;
  /** Can be read once, before the next file is asked for. */
  readonly parts: AsyncIterable<Uint8Array>;
}

/**
 * The files of a tar archive as they arrive, so that none has to fit in memory. Reads ustar, with pax and GNU long
 * names. Anything but files and folders, a path that leads out of a folder and a path that comes twice are refused.
 */
export async function* readTar(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<TarFile> {
  const reader = new ChunkReader(chunks);
  try {
    yield* filesOf(reader);
  } finally {
    await reader.close();
  }
}

async function* filesOf(reader: ChunkReader): AsyncGenerator<TarFile> {
  const seen = new Set<string>();
  let longPath: string | undefined;
  let longSize: string | undefined;
  for (;;) {
    const header = await reader.read(BLOCK);
    if (header.every((byte) => byte === 0)) return reader.drain();
    if (sumOf(header) !== octal(header, 148, 8)) throw new Error("the archive is damaged: a header has a wrong checksum");
    const type = String.fromCharCode(header[156] ?? 0);
    const isExtension = type === "x" || type === "L";
    const size = isExtension || longSize === undefined ? octal(header, 124, 12) : numberOf(longSize, 10);
    const padding = (BLOCK - (size % BLOCK)) % BLOCK;
    if (isExtension) {
      if (size > MAX_EXTENSION) throw new Error(`the archive has a header of ${size} bytes`);
      const data = await reader.read(size);
      await reader.read(padding);
      if (type === "L") {
        longPath = textOf(data, 0, size);
      } else {
        const records = paxRecords(data);
        longPath = records.get("path") ?? longPath;
        longSize = records.get("size");
      }
      continue;
    }

    const isFolder = type === "5";
    const path = (longPath ?? headerPath(header)).replace(isFolder ? /\/$/u : /$^/u, "");
    longPath = undefined;
    longSize = undefined;
    if (!isFolder && type !== "0" && type !== "\0") throw new Error(`the archive entry ${JSON.stringify(path)} is not a file`);
    requireSafe(path);
    if (seen.has(path)) throw new Error(`the archive has ${JSON.stringify(path)} twice`);
    seen.add(path);
    const parts = reader.take(size);
    if (!isFolder) yield { path, parts };
    // What the reader of the file has left, which is nothing when it has read to the end.
    while (!(await parts.next()).done);
    await reader.read(padding);
  }
}

function headerOf(path: Uint8Array, size: number, type: "0" | "x"): Uint8Array {
  const header = new Uint8Array(BLOCK);
  const put = (start: number, text: string) => header.set(encoder.encode(text), start);
  header.set(path.subarray(0, 100));
  put(100, "0000644\0");
  put(108, "0000000\0");
  put(116, "0000000\0");
  put(124, `${size.toString(8).padStart(11, "0")}\0`);
  put(136, "00000000000\0");
  put(156, type);
  put(257, "ustar\0");
  put(263, "00");
  put(148, `${sumOf(header).toString(8).padStart(6, "0")}\0 `);
  return header;
}

const paddingOf = (size: number): Uint8Array => new Uint8Array((BLOCK - (size % BLOCK)) % BLOCK);

/** Its length counts the digits of the length too. */
function paxRecord(key: string, value: string): Uint8Array {
  const rest = encoder.encode(` ${key}=${value}\n`).length;
  let length = rest + 1;
  while (rest + String(length).length !== length) length = rest + String(length).length;
  return encoder.encode(`${length} ${key}=${value}\n`);
}

/** A POSIX tar archive. Each file is read twice, because its size comes before it, and never held as a whole. */
export async function* writeTar(files: Iterable<readonly [path: string, content: Content]>): AsyncGenerator<Uint8Array> {
  for (const [path, content] of files) {
    let size = 0;
    for await (const chunk of content.open()) size += chunk.length;
    const name = encoder.encode(path);
    const records = [
      ...(name.length > 100 ? [paxRecord("path", path)] : []),
      ...(size > MAX_HEADER_SIZE ? [paxRecord("size", String(size))] : []),
    ];
    if (records.length > 0) {
      const data = Buffer.concat(records);
      yield headerOf(encoder.encode("pax"), data.length, "x");
      yield data;
      yield paddingOf(data.length);
    }
    yield headerOf(name, size > MAX_HEADER_SIZE ? 0 : size, "0");
    let written = 0;
    for await (const chunk of content.open()) {
      written += chunk.length;
      yield chunk;
    }
    if (written !== size) throw new Error(`${path} has changed while it was archived`);
    yield paddingOf(size);
  }
  yield new Uint8Array(2 * BLOCK);
}
