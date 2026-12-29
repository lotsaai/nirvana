/** Bytes that never change. Each `open` reads them from the start, however far another reader has come. */
export interface Content {
  open(): AsyncIterable<Uint8Array>;
}

export const contentOf = (...chunks: readonly Uint8Array[]): Content => ({
  async *open() {
    yield* chunks;
  },
});

export async function isEmpty(content: Content): Promise<boolean> {
  for await (const chunk of content.open()) if (chunk.length > 0) return false;
  return true;
}
