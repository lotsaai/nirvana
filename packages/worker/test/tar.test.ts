import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contentOf } from "../src/lib/content.ts";
import { readTar, writeTar } from "../src/lib/tar.ts";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "nirvana-tar-"));
  dirs.push(dir);
  return dir;
}

const LONG = `${"p".repeat(90)}/${"f".repeat(120)}-é.jsonl`;
const PREFIXED = `${"m".repeat(80)}/${"n".repeat(80)}`;

/** Runs GNU tar in a folder that holds these files, and a symbolic link. */
async function systemTar(files: Readonly<Record<string, string>>, ...args: readonly string[]): Promise<Uint8Array> {
  const binary = Bun.which(process.platform === "darwin" ? "gtar" : "tar");
  if (!binary) throw new Error("Archive tests require GNU tar (on macOS: brew install gnu-tar).");
  const dir = await scratch();
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
  await symlink("/etc", join(dir, "link"));
  const tar = Bun.spawn([binary, "-cf", "-", ...args], { cwd: dir, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [bytes, stderr, code] = await Promise.all([tar.stdout.bytes(), tar.stderr.text(), tar.exited]);
  if (code !== 0) throw new Error(stderr);
  return bytes;
}

/** Chunks of a size that no part of an archive has. */
async function* chunksOf(bytes: Uint8Array, size = 77): AsyncGenerator<Uint8Array> {
  for (let start = 0; start < bytes.length; start += size) yield bytes.subarray(start, start + size);
}

async function extract(tar: Uint8Array, size?: number): Promise<string> {
  const folder = join(await scratch(), "out");
  for await (const { path, parts } of readTar(chunksOf(tar, size))) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), Buffer.concat(await Array.fromAsync(parts)));
  }
  return folder;
}

const refusal = async (tar: Uint8Array): Promise<string> =>
  extract(tar).then(
    () => "not refused",
    (error: Error) => error.message,
  );

test("an archive that was written is read back", async () => {
  const files = { base: "abc", "t/empty": "", [LONG]: "x".repeat(5000), exact: "y".repeat(1024) };
  const entries = Object.entries(files).map(([path, text]) => [path, contentOf(Buffer.from(text))] as const);
  const folder = await extract(Buffer.concat(await Array.fromAsync(writeTar(entries))));
  for (const [path, text] of Object.entries(files)) expect(await readFile(join(folder, path), "utf8")).toBe(text);
});

test.each([
  ["ustar", PREFIXED],
  ["pax", LONG],
  ["gnu", LONG],
])("the files of a %s archive, with folders and long paths", async (format, long) => {
  const files = { base: "b".repeat(1024), "t/empty": "", "t/a/one.txt": "one", [`t/${long}`]: "long" };
  const folder = await extract(await systemTar(files, `--format=${format}`, "base", "t"));
  for (const [path, content] of Object.entries(files)) expect(await readFile(join(folder, path), "utf8")).toBe(content);
});

test.each([1, 511, 512, 513, 1 << 20])("an archive of Bun in chunks of %d bytes", async (size) => {
  const files = { base: "abc", [LONG]: "x".repeat(5000), "a/b": "" };
  const folder = await extract(await new Bun.Archive(files).bytes(), size);
  for (const [path, content] of Object.entries(files)) expect(await readFile(join(folder, path), "utf8")).toBe(content);
});

test("the size in a pax header counts", async () => {
  const folder = await extract(await systemTar({ a: "content" }, "--format=pax", "--pax-option=size:=3", "a"));
  expect(await readFile(join(folder, "a"), "utf8")).toHaveLength(3);
});

test.each([
  ["an absolute path", ["-P", "--transform=s,^a$,/tmp/nirvana-escaped,", "a"], "unsafe path"],
  ["a parent folder", ["-P", "--transform=s,^a$,x/../../nirvana-escaped,", "a"], "unsafe path"],
  ["a long path with a parent folder", ["-P", `--transform=s,^a$,${"x/".repeat(60)}../y,`, "a"], "unsafe path"],
  ["an empty part", ["-P", "--transform=s,^a$,x//y,", "a"], "unsafe path"],
  ["a backslash", ["--transform=s,^a$,x\\\\y,", "a"], "unsafe path"],
  ["a symbolic link", ["link", "a"], "not a file"],
  ["a hard link", ["a", "a"], "not a file"],
  ["a device", ["-C", "/", "dev/null"], "not a file"],
  ["a file twice", ["--hard-dereference", "a", "a"], "twice"],
])("%s is refused", async (_name, args, message) => {
  expect(await refusal(await systemTar({ a: "a" }, ...args))).toContain(message);
  expect(existsSync("/tmp/nirvana-escaped")).toBe(false);
});

test("an archive that is cut off or damaged is refused", async () => {
  const tar = await systemTar({ a: "a".repeat(2000) }, "a");
  for (const length of [0, 100, 512, 1000, 512 + 2000, 512 + 2048]) expect(await refusal(tar.subarray(0, length))).toContain("cut off");
  const damaged = tar.slice();
  damaged[0] = 0x62;
  expect(await refusal(damaged)).toContain("checksum");
});
