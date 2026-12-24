import { deepStrictEqual, ok } from "node:assert/strict";
import type { Transcript } from "../../../packages/agents/src/index.ts";

// Fixture encoding, not a design requirement. Compare session files by name and content.
export async function checkpointBytes(files: Transcript, base: string) {
  const transcript = Object.fromEntries(Object.entries(files).map(([name, text]) => [`transcript/${name}`, text]));
  const archive = new Bun.Archive({ ...transcript, base, "workspace.diff": "" });
  return new Uint8Array(Bun.zstdCompressSync(await archive.bytes()));
}

export async function checkpointFiles(bytes: Uint8Array) {
  const files = await new Bun.Archive(Bun.zstdDecompressSync(bytes)).files();
  const transcript: Transcript = {};
  for (const [name, file] of files) {
    if (name.startsWith("transcript/")) transcript[name.slice("transcript/".length)] = await file.text();
  }
  ok(Object.keys(transcript).length, "checkpoint missing session files");
  return {
    transcript,
    base: (await files.get("base")?.text())?.trimEnd(),
    result: await files.get("result.json")?.text(),
    diff: files.get("workspace.diff"),
  };
}

export async function checkTranscript(response: Response, expected: Transcript) {
  const text = Bun.zstdDecompressSync(new Uint8Array(await response.arrayBuffer())).toString("utf8");
  const actual = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of text.split(/(?<=\n)/u)) {
    if (line.startsWith('{"nirvana_file":')) {
      const header: { nirvana_file: string } = JSON.parse(line);
      ok(!actual.has(header.nirvana_file), "duplicate transcript file");
      current = [];
      actual.set(header.nirvana_file, current);
    } else {
      ok(current, "missing transcript filename");
      current.push(line);
    }
  }
  deepStrictEqual(Object.fromEntries([...actual].map(([name, lines]) => [name, lines.join("")])), expected);
}
