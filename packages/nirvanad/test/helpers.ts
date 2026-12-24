/** An id that a test makes up. The type is that of the place where it is used. */
export const brand = <T extends string>(value: string): T => value as T;

/** A checkpoint with these session files, as a worker uploads it. */
export async function archive(transcript: { [name: string]: string }): Promise<Uint8Array<ArrayBuffer>> {
  const files = Object.fromEntries(Object.entries(transcript).map(([name, text]) => [`transcript/${name}`, text]));
  const tar = await new Bun.Archive({ ...files, base: "a".repeat(40), "workspace.diff": "" }).bytes();
  return new Uint8Array(await Bun.zstdCompress(tar));
}
