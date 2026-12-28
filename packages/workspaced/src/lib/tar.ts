import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";

const BLOCK = 512;
/** Far more than a path takes. What extends a header is held in memory, other than a file. */
const MAX_EXTENSION = 1024 ** 2;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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

function checkSum(header: Uint8Array): void {
  // The sum counts its own field as eight spaces.
  const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
  if (sum !== octal(header, 148, 8)) throw new Error("the archive is damaged: a header has a wrong checksum");
}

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

/**
 * Unpacks a tar archive into a folder as it arrives, so that no file has to fit in memory. Reads ustar, with pax and GNU
 * long names. Anything but files and folders, a path that leads out of the folder and a path that comes twice are refused.
 */
export async function extractTar(chunks: AsyncIterable<Uint8Array>, folder: string): Promise<void> {
  const reader = new ChunkReader(chunks);
  const seen = new Set<string>();
  await mkdir(folder, { recursive: true });
  let longPath: string | undefined;
  let longSize: string | undefined;
  for (;;) {
    const header = await reader.read(BLOCK);
    if (header.every((byte) => byte === 0)) return reader.drain();
    checkSum(header);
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
    const target = join(folder, path);
    if (isFolder) {
      await mkdir(target, { recursive: true });
    } else {
      await mkdir(dirname(target), { recursive: true });
      // Fails when the file is there, such as under a name that this file system takes for the same.
      await using file = await open(target, "wx");
      for await (const part of reader.take(size)) await file.appendFile(part);
    }
    await reader.read(padding);
  }
}
