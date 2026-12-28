import { commitId, encodeDef, parseCheckpointResult } from "@nirvana/wire";
import type { CheckpointEnd, CheckpointResult, CommitId } from "@nirvana/wire";

export type CheckpointBundle =
  /** The best-effort checkpoint of a failed or cancelled execution. */
  | { readonly kind: "absent" }
  /** Nothing changed, so no commit was made. */
  | { readonly kind: "empty" }
  | { readonly kind: "present"; readonly bytes: Uint8Array };

type EndOf<K extends CheckpointEnd["kind"]> = CheckpointResult & { readonly end: { readonly kind: K } };

/** The agent outcome, which decides whether there is a bundle (docs/design/v0.md, 5.2). */
type CheckpointOutcome =
  | {
      readonly result: EndOf<"completed" | "question">;
      readonly bundle: Exclude<CheckpointBundle, { readonly kind: "absent" }>;
    }
  | {
      /** Null when no agent outcome was recorded. */
      readonly result: EndOf<"failed"> | null;
      readonly bundle: Extract<CheckpointBundle, { readonly kind: "absent" }>;
    };

export type Checkpoint = {
  /** The session files of the harness, by their path under `transcript/`. */
  readonly transcript: ReadonlyMap<string, Uint8Array>;
  readonly base: CommitId;
} & CheckpointOutcome;

const TRANSCRIPT = "transcript/";
const BASE = "base";
const RESULT = "result.json";
const BUNDLE = "workspace.bundle";
const BLOCK = 512;

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function checkedPath(path: string): string {
  const parts = path.split("/");
  if (path.includes("\\") || parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`unsafe path in the checkpoint: ${JSON.stringify(path)}`);
  }
  return path;
}

const isFailed = (result: CheckpointResult): result is EndOf<"failed"> => result.end.kind === "failed";
const isWork = (result: CheckpointResult): result is EndOf<"completed" | "question"> => !isFailed(result);

function checkedOutcome(result: CheckpointResult | null, bundle: CheckpointBundle): CheckpointOutcome {
  if (bundle.kind === "absent") {
    if (result === null || isFailed(result)) return { result, bundle };
  } else if (result !== null && isWork(result)) {
    return { result, bundle };
  }
  throw new Error(`the bundle of the checkpoint contradicts the outcome: ${bundle.kind} with ${result?.end.kind ?? "no outcome"}`);
}

export async function packCheckpoint({ transcript, base, ...outcome }: Checkpoint): Promise<Uint8Array> {
  const { result, bundle } = checkedOutcome(outcome.result, outcome.bundle);
  const entries = new Map<string, string | Uint8Array>();
  for (const [path, bytes] of transcript) entries.set(checkedPath(`${TRANSCRIPT}${path}`), bytes);
  entries.set(BASE, base);
  if (result !== null) entries.set(RESULT, encodeDef("CheckpointResult", result));
  if (bundle.kind === "empty") entries.set(BUNDLE, new Uint8Array());
  if (bundle.kind === "present") {
    if (bundle.bytes.length === 0) throw new Error("a bundle without bytes is an empty one");
    entries.set(BUNDLE, bundle.bytes);
  }
  return Bun.zstdCompress(await new Bun.Archive(Object.fromEntries(entries)).bytes());
}

export async function unpackCheckpoint(archive: Uint8Array): Promise<Checkpoint> {
  const transcript = new Map<string, Uint8Array>();
  const single = new Map<string, Uint8Array>();
  for (const [path, bytes] of readTar(await Bun.zstdDecompress(archive))) {
    if (path.startsWith(TRANSCRIPT)) transcript.set(path.slice(TRANSCRIPT.length), bytes);
    else if (path === BASE || path === RESULT || path === BUNDLE) single.set(path, bytes);
    else throw new Error(`unknown entry in the checkpoint: ${JSON.stringify(path)}`);
  }
  const base = single.get(BASE);
  if (!base) throw new Error("the checkpoint has no base");
  const result = single.get(RESULT);
  const bundle = single.get(BUNDLE);
  return {
    transcript,
    base: commitId(utf8.decode(base)),
    ...checkedOutcome(result ? parseCheckpointResult(utf8.decode(result)) : null, bundleOf(bundle)),
  };
}

function bundleOf(bytes: Uint8Array | undefined): CheckpointBundle {
  if (!bytes) return { kind: "absent" };
  return bytes.length === 0 ? { kind: "empty" } : { kind: "present", bytes };
}

/**
 * The files of a tar archive. Bun.Archive returns them as a map, in which a duplicate, a link and a device cannot be
 * seen, so this reads the headers itself: ustar with its prefix field, pax `path` and `size`, and GNU long names.
 */
function readTar(tar: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  const seen = new Set<string>();
  let longPath: string | null = null;
  let paxSize: number | null = null;
  let offset = 0;
  for (;;) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.length < BLOCK) throw new Error("the checkpoint is truncated: its tar archive has no end");
    if (header.every((byte) => byte === 0)) {
      if (longPath !== null || paxSize !== null) throw new Error("the checkpoint is truncated: a tar header has no entry");
      return files;
    }
    checkHeaderSum(header);
    const type = String.fromCharCode(header[156] ?? 0);
    const isExtension = type === "x" || type === "L";
    const size = (isExtension ? null : paxSize) ?? octal(header, 124, 12);
    const start = offset + BLOCK;
    const data = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / BLOCK) * BLOCK;
    if (data.length < size || offset > tar.length) throw new Error("the checkpoint is truncated: a tar entry is cut off");

    if (type === "L") {
      longPath = text(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      const attributes = paxAttributes(data);
      longPath = attributes.get("path") ?? longPath;
      const declared = attributes.get("size");
      paxSize = declared === undefined ? null : paxNumber(declared);
      continue;
    }

    const path = longPath ?? headerPath(header);
    longPath = null;
    paxSize = null;
    const isDirectory = type === "5";
    if (!isDirectory && type !== "0" && type !== "\0") {
      throw new Error(`the checkpoint entry ${JSON.stringify(path)} is not a file (tar type ${JSON.stringify(type)})`);
    }
    const name = checkedPath(isDirectory ? path.replace(/\/$/u, "") : path);
    if (seen.has(name)) throw new Error(`duplicate entry in the checkpoint: ${JSON.stringify(name)}`);
    seen.add(name);
    if (!isDirectory) files.set(name, data);
    else if (!`${name}/`.startsWith(TRANSCRIPT)) throw new Error(`unknown folder in the checkpoint: ${JSON.stringify(name)}`);
  }
}

/** A text field, which ends at its first NUL. */
function text(block: Uint8Array, start: number, length: number): string {
  const field = block.subarray(start, start + length);
  const end = field.indexOf(0);
  return utf8.decode(end === -1 ? field : field.subarray(0, end));
}

function headerPath(header: Uint8Array): string {
  const name = text(header, 0, 100);
  // Only POSIX ustar ("ustar" NUL) has a prefix. GNU ("ustar ") has times in that place.
  const isUstar = text(header, 257, 6) === "ustar" && header[262] === 0;
  const prefix = isUstar ? text(header, 345, 155) : "";
  return prefix === "" ? name : `${prefix}/${name}`;
}

function octal(header: Uint8Array, start: number, length: number): number {
  const field = text(header, start, length).trim();
  if (!/^[0-7]+$/u.test(field)) throw new Error(`invalid number in a tar header: ${JSON.stringify(field)}`);
  return Number.parseInt(field, 8);
}

function checkHeaderSum(header: Uint8Array): void {
  // The sum counts its own field as eight spaces.
  const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
  if (sum !== octal(header, 148, 8)) throw new Error("the checkpoint is not a tar archive: a header has a wrong checksum");
}

/** The records of a pax header: `<length> <key>=<value>\n`, where the length counts the whole record in bytes. */
function paxAttributes(data: Uint8Array): Map<string, string> {
  const attributes = new Map<string, string>();
  let rest = data;
  while (rest.length > 0) {
    const length = paxNumber(utf8.decode(rest.subarray(0, Math.max(rest.indexOf(32), 0))));
    const record = utf8.decode(rest.subarray(rest.indexOf(32) + 1, length));
    const equals = record.indexOf("=");
    if (length > rest.length || equals === -1 || !record.endsWith("\n")) throw new Error("invalid pax record in the checkpoint");
    attributes.set(record.slice(0, equals), record.slice(equals + 1, -1));
    rest = rest.subarray(length);
  }
  return attributes;
}

function paxNumber(digits: string): number {
  if (!/^[0-9]{1,15}$/u.test(digits)) throw new Error(`invalid number in a pax header: ${JSON.stringify(digits)}`);
  return Number.parseInt(digits, 10);
}
