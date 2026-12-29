import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Transport } from "@nirvana/wire";

const EVIDENCE_ROOT = join(import.meta.dir, "../../.tmp/verify-evidence");
const REDACTED = "[redacted]";

/** A run id is part of paths, and of what a process scan searches for. */
export function checkedRunId(id: string): string {
  if (!/^[A-Za-z0-9_-]+$/u.test(id)) throw new Error(`a run id has only letters, digits, "-" and "_": ${id}`);
  return id;
}

// JSON may escape the characters that separate the parts of a URL, which would hide a signature from the patterns.
const unescapeUrl = (text: string): string =>
  text.replace(/\\u00(26|2f|3d|3f)/giu, (_, code: string) => String.fromCharCode(Number.parseInt(code, 16))).replaceAll("\\/", "/");

/** Works on text and not on JSON, because a frame that is not valid JSON must not leak a secret either. */
const redactPatterns = (text: string): string =>
  unescapeUrl(text)
    .replace(/\b(Bearer\s+)[^\s"'\\,}]+/giu, `$1${REDACTED}`)
    .replace(/("token"\s*:\s*")[^"]*/giu, `$1${REDACTED}`)
    .replace(/(token["'\\]*\s*[:=]\s*["'\\]*)[^"',}\s\\]+/giu, `$1${REDACTED}`)
    .replace(/(https?:\/\/[^\s"'?]+\?)[^\s"']*/giu, `$1${REDACTED}`)
    .replace(/(X-Amz-[A-Za-z-]+(?:=|%3D))[^&\s"'\\]*/giu, `$1${REDACTED}`);

export interface TracedFrame {
  readonly direction: "sent" | "received";
  /** Which client or test double saw the frame. */
  readonly connection: string;
  readonly transport: Transport;
  readonly frame: string;
}

/** Keeps what a run did in `.tmp/verify-evidence/<run id>/`, without its secrets. */
export class Evidence {
  readonly dir: string;
  readonly #secrets = new Set<string>();
  readonly #named = new Map<string, number>();

  constructor(runId: string) {
    this.dir = join(EVIDENCE_ROOT, checkedRunId(runId));
    mkdirSync(this.dir, { recursive: true });
  }

  /** A value that no text of the evidence may contain, wherever it occurs. */
  addSecret(value: string): void {
    if (value !== "") this.#secrets.add(value);
  }

  /** A name such as `fault-proxy-2`, which nothing else of this run has. */
  newName(kind: string): string {
    const count = (this.#named.get(kind) ?? 0) + 1;
    this.#named.set(kind, count);
    return `${kind}-${count}`;
  }

  redact(text: string): string {
    let redacted = text;
    for (const secret of this.#secrets) redacted = redacted.replaceAll(secret, REDACTED);
    return redactPatterns(redacted);
  }

  trace({ direction, connection, transport, frame }: TracedFrame): void {
    const entry = { time: new Date().toISOString(), direction, connection, transport, frame: this.redact(frame) };
    appendFileSync(join(this.dir, "rpc-trace.jsonl"), `${JSON.stringify(entry)}\n`);
  }

  appendText(name: string, text: string): void {
    appendFileSync(this.#file(name), this.redact(text));
  }

  /** The bytes are stored as they are. */
  writeBinary(name: string, bytes: Uint8Array): void {
    writeFileSync(this.#file(name), bytes);
  }

  #file(name: string): string {
    if (name.split("/").some((part) => part === "" || part === "." || part === "..")) {
      throw new Error(`not a file name inside the evidence folder: ${name}`);
    }
    const file = join(this.dir, name);
    mkdirSync(dirname(file), { recursive: true });
    return file;
  }
}
