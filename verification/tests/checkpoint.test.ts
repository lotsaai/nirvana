import { describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type Checkpoint, packCheckpoint, unpackCheckpoint } from "../src/checkpoint.ts";
import { COMMIT, rejection, scratchDir, useCleanup } from "./helpers.ts";

const defer = useCleanup();
const encode = (text: string) => new TextEncoder().encode(text);
const RESULT = {
  agent: "claude",
  agent_session_id: "s1",
  end: { kind: "completed", summary: "Done", usage: { input_tokens: 1, output_tokens: 2 } },
} as const;
const { usage } = RESULT.end;
const QUESTION = { ...RESULT, end: { kind: "question", id: "q1", text: "A or B?", usage } } as const;
const FAILED = { ...RESULT, end: { kind: "failed", summary: "Out of credit", usage } } as const;
const LONG = `projects/${"p".repeat(90)}/${"f".repeat(120)}-é.jsonl`;
const FULL: Checkpoint = {
  transcript: new Map([
    ["s1.jsonl", encode("{}\n")],
    [LONG, new Uint8Array([0, 200, 255])],
    ["empty", new Uint8Array()],
  ]),
  base: COMMIT,
  result: RESULT,
  bundle: { kind: "present", bytes: new Uint8Array([0xff, 0xfe, 0, 10, 0x80]) },
};

/** Runs the system tar in a folder that holds these files. */
async function systemTar(files: Record<string, string>, args: readonly string[]): Promise<Uint8Array> {
  const dir = await scratchDir(defer);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  const proc = Bun.spawn(["tar", "-cf", "-", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [bytes, stderr, code] = await Promise.all([proc.stdout.bytes(), proc.stderr.text(), proc.exited]);
  if (code !== 0) throw new Error(stderr);
  return bytes;
}

const unpackTar = async (tar: Uint8Array) => unpackCheckpoint(await Bun.zstdCompress(tar));
const refused = async (tar: Uint8Array) => (await rejection(unpackTar(tar))).message;

describe("round trip", () => {
  test("a full checkpoint, with a long path and bytes that are not UTF-8", async () => {
    expect(await unpackCheckpoint(await packCheckpoint(FULL))).toEqual(FULL);
  });

  const BYTES = { kind: "present", bytes: new Uint8Array([1]) } as const;
  const parts = { transcript: new Map<string, Uint8Array>(), base: COMMIT };
  test.each<Checkpoint>([
    { ...parts, result: null, bundle: { kind: "absent" } },
    { ...parts, result: RESULT, bundle: { kind: "empty" } },
    { ...parts, result: QUESTION, bundle: { kind: "empty" } },
    { ...parts, result: QUESTION, bundle: BYTES },
  ])("the outcome $result.end.kind with a bundle that is $bundle.kind", async (checkpoint) => {
    expect(await unpackCheckpoint(await packCheckpoint(checkpoint))).toEqual(checkpoint);
  });

  test("the system tar extracts what is packed, and base has no line break", async () => {
    const dir = await scratchDir(defer);
    await writeFile(join(dir, "c.tar"), await Bun.zstdDecompress(await packCheckpoint(FULL)));
    const proc = Bun.spawn(["tar", "-xf", "c.tar"], { cwd: dir, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    expect(await proc.exited).toBe(0);
    expect(await readFile(join(dir, "base"), "utf8")).toBe(COMMIT);
    expect(new Uint8Array(await readFile(join(dir, "transcript", LONG)))).toEqual(new Uint8Array([0, 200, 255]));
  });
});

describe("archives of the system tar", () => {
  const files = { base: COMMIT, [`transcript/${LONG}`]: "long", "transcript/a/b.jsonl": "b" };

  test.each(["ustar", "pax", "gnu"])("format %s, with folders and long paths", async (format) => {
    // ustar has no room for a part of more than 100 characters.
    const { [`transcript/${LONG}`]: _, ...short } = files;
    const medium = { ...short, [`transcript/${"m".repeat(80)}/${"n".repeat(80)}`]: "medium" };
    const present = format === "ustar" ? medium : files;
    const { transcript, base } = await unpackTar(await systemTar(present, [`--format=${format}`, "base", "transcript"]));
    expect(base).toBe(COMMIT);
    const expected = Object.keys(present).filter((path) => path !== "base");
    expect([...transcript.keys()].map((path) => `transcript/${path}`).toSorted()).toEqual(expected.toSorted());
  });

  test("an entry twice", async () => {
    // Without --hard-dereference a second mention of the same file becomes a link to the first.
    const tar = await systemTar({ base: COMMIT }, ["--hard-dereference", "base", "base"]);
    expect(await refused(tar)).toContain('duplicate entry in the checkpoint: "base"');
  });

  test.each([
    ["a symbolic link", ["--transform=s,^link$,transcript/link,", "base", "link"], "is not a file"],
    ["a hard link", ["base", "transcript/one", "transcript/two"], "is not a file"],
    ["a device", ["base", "--transform=s,^dev/null$,transcript/null,", "-C", "/", "dev/null"], "is not a file"],
    ["an unknown file", ["base", "other"], 'unknown entry in the checkpoint: "other"'],
    ["an unknown folder", ["base", "folder"], 'unknown folder in the checkpoint: "folder"'],
    ["an absolute path", ["-P", "base", "--transform=s,^other$,/transcript/x,", "other"], "unsafe path"],
    ["a parent folder", ["-P", "base", "--transform=s,^other$,transcript/../x,", "other"], "unsafe path"],
    ["an empty part", ["-P", "base", "--transform=s,^other$,transcript//x,", "other"], "unsafe path"],
    ["a backslash", ["base", "--transform=s,^other$,transcript/a\\\\b,", "other"], "unsafe path"],
    ["no base", ["transcript/one"], "has no base"],
  ])("%s is refused", async (_name, args, message) => {
    const dir = await scratchDir(defer);
    const setup = Bun.spawn(
      [
        "sh",
        "-c",
        "mkdir transcript folder && echo x > other && echo 1 > transcript/one && ln transcript/one transcript/two && ln -s base link",
      ],
      { cwd: dir },
    );
    expect(await setup.exited).toBe(0);
    await writeFile(join(dir, "base"), COMMIT);
    const proc = Bun.spawn(["tar", "-cf", "-", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [tar, stderr, code] = await Promise.all([proc.stdout.bytes(), proc.stderr.text(), proc.exited]);
    expect([stderr, code]).toEqual(["", 0]);
    expect(await refused(tar)).toContain(message);
  });
});

describe("contents", () => {
  const archive = (files: Record<string, string>) => new Bun.Archive(files).bytes();

  test.each([
    ["a line break after the hash", `${COMMIT}\n`],
    ["a short hash", "abc1234"],
    ["nothing", ""],
  ])("base with %s is refused", async (_name, base) => {
    expect(await refused(await archive({ base }))).toContain("commitId");
  });

  test.each([
    ["is not JSON", "{", "CheckpointResult: not JSON"],
    ["does not satisfy its schema", '{"agent":"claude"}', "CheckpointResult"],
  ])("result.json that %s is refused", async (_name, result, message) => {
    expect(await refused(await archive({ base: COMMIT, "result.json": result }))).toContain(message);
  });

  test("a present bundle without bytes is not packed", async () => {
    const error = await rejection(packCheckpoint({ ...FULL, bundle: { kind: "present", bytes: new Uint8Array() } }));
    expect(error.message).toContain("an empty one");
  });

  test("an unsafe transcript path is not packed", async () => {
    const error = await rejection(packCheckpoint({ ...FULL, transcript: new Map([["../x", encode("x")]]) }));
    expect(error.message).toContain("unsafe path");
  });
});

describe("damaged archives", () => {
  test("every cut of the compressed bytes, and bytes that are not zstd, are refused", async () => {
    const packed = await packCheckpoint(FULL);
    for (const end of [0, 3, Math.floor(packed.length / 2), packed.length - 1]) {
      expect(await rejection(unpackCheckpoint(packed.subarray(0, end)))).toBeInstanceOf(Error);
    }
    expect(await rejection(unpackCheckpoint(encode("not zstd at all")))).toBeInstanceOf(Error);
  });

  test("every cut of the tar archive before its end is refused", async () => {
    const tar = await Bun.zstdDecompress(await packCheckpoint(FULL));
    const end = tar.findLastIndex((byte) => byte !== 0);
    for (let length = 0; length <= end; length += 256) expect(await refused(tar.subarray(0, length))).toContain("truncated");
  });

  test("a damaged header is refused", async () => {
    const tar = new Uint8Array(await Bun.zstdDecompress(await packCheckpoint({ ...FULL, transcript: new Map() })));
    tar.set(encode("c"), 0);
    expect(await refused(tar)).toContain("wrong checksum");
  });
});

describe("an outcome that contradicts the bundle", () => {
  const parts = { transcript: new Map<string, Uint8Array>(), base: COMMIT };
  const empty = { kind: "empty" } as const;
  const absent = { kind: "absent" } as const;
  const present = { kind: "present", bytes: new Uint8Array([1]) } as const;

  test("is refused by the compiler and by the packer", async () => {
    const contradictions: readonly Checkpoint[] = [
      // @ts-expect-error a completed execution always has a bundle
      { ...parts, result: RESULT, bundle: absent },
      // @ts-expect-error a question always has a bundle
      { ...parts, result: QUESTION, bundle: absent },
      // @ts-expect-error no outcome, so nothing says that there were no changes
      { ...parts, result: null, bundle: empty },
      // @ts-expect-error no outcome, but a bundle
      { ...parts, result: null, bundle: present },
      // @ts-expect-error a failed execution leaves no outcome
      { ...parts, result: FAILED, bundle: absent },
      // @ts-expect-error a failed execution has no bundle
      { ...parts, result: FAILED, bundle: empty },
      // @ts-expect-error a failed execution has no bundle
      { ...parts, result: FAILED, bundle: present },
    ];
    for (const checkpoint of contradictions) {
      expect((await rejection(packCheckpoint(checkpoint))).message).toContain("contradicts the outcome");
    }
  });

  test.each([
    ["completed", RESULT, null, "contradicts the outcome"],
    ["question", QUESTION, null, "contradicts the outcome"],
    ["none", null, "", "contradicts the outcome"],
    ["none", null, "bytes", "contradicts the outcome"],
    ["failed", FAILED, null, "CheckpointResult"],
    ["failed", FAILED, "", "CheckpointResult"],
    ["failed", FAILED, "bytes", "CheckpointResult"],
  ])("is refused in an archive: %s, %j, bundle %j", async (_kind, result, bundle, reason) => {
    const files = {
      base: COMMIT,
      ...(result === null ? {} : { "result.json": JSON.stringify(result) }),
      ...(bundle === null ? {} : { "workspace.bundle": bundle }),
    };
    expect(await refused(await new Bun.Archive(files).bytes())).toContain(reason);
  });
});
