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

export async function checkLocalArchive(bytes: Uint8Array, task: string, execution: string) {
  const files = await checkpointFiles(bytes);
  deepStrictEqual(files.transcript, { "0_session.jsonl": `${JSON.stringify({ task, reply: "", steer: "" })}\n` });
  if (task === "takeover-small") {
    ok(files.diff, "§5.2 a temporary Git error cannot authorize diff omission");
    ok((await files.diff.text()).includes(execution), "missing work in a small diff");
  }
}

export async function storedCheckpoint(url: string, execution: string) {
  const response = await fetch(`${url}/fixture-checkpoint/${execution}`);
  ok(response.status === 200, `missing stored checkpoint for ${execution}`);
  return checkpointFiles(new Uint8Array(await response.arrayBuffer()));
}
