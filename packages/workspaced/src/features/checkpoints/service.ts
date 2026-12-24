import type { Transcript } from "@nirvana/agents";
import { commitId, type CommitId } from "@nirvana/workspace";
import type { AgentEnd, Work } from "../record";

// The checkpoint of a job execution (docs/design/v0.md, 5.2): a tar archive compressed with zstd.

const SESSION_FILES = "transcript/";
const BASE = "base";
const RESULT = "result.json";
const DIFF = "workspace.diff";

export type Checkpoint = {
  transcript: Transcript;
  /** The commit that the workspace was created from. */
  base: CommitId;
  /** How the agent's work ended. Null when it was stopped. */
  result: { agent: string; agent_session_id: Work["agent_session_id"]; end: AgentEnd } | null;
  /** Everything that changed since the base. Empty when nothing did, null when the workspace cannot be restored. */
  diff: Uint8Array | null;
};

/** A diff that would make the archive larger than `limit` is left out as a whole. */
export async function packCheckpoint({ transcript, base, result, diff }: Checkpoint, limit: number): Promise<Uint8Array> {
  const pack = async (files: { [name: string]: string | Uint8Array }) => Bun.zstdCompress(await new Bun.Archive(files).bytes());
  const files = {
    ...Object.fromEntries(Object.entries(transcript).map(([name, text]) => [SESSION_FILES + name, text])),
    [BASE]: base,
    ...(result ? { [RESULT]: JSON.stringify(result) } : {}),
  };
  if (diff) {
    const whole = await pack({ ...files, [DIFF]: diff });
    if (whole.byteLength <= limit) return whole;
  }
  return pack(files);
}

export async function unpackCheckpoint(archive: Uint8Array): Promise<Checkpoint> {
  const files = await new Bun.Archive(await Bun.zstdDecompress(archive)).files();
  const transcript: Transcript = {};
  for (const [name, file] of files) if (name.startsWith(SESSION_FILES)) transcript[name.slice(SESSION_FILES.length)] = await file.text();
  const result = await files.get(RESULT)?.text();
  return {
    transcript,
    base: commitId(((await files.get(BASE)?.text()) ?? "").trim()),
    result: result === undefined ? null : (JSON.parse(result) as Checkpoint["result"]), // written by packCheckpoint
    diff: (await files.get(DIFF)?.bytes()) ?? null,
  };
}
