/** Ids of one kind sort in the order in which they were made. */
export const compareIds = (a: string, b: string): number => {
  if (a === b) return 0;
  return a < b ? -1 : 1;
};

export interface Page<Item, Id> {
  readonly items: readonly Item[];
  /** The last id of this page when more items follow. */
  readonly next: Id | null;
}

const MAX_PAGE_LIMIT = 0x7fff_ffff;

/** Read one extra row to distinguish a full final page from one with a successor. */
export function pageOf<Item, Id extends string>(
  select: (after: Id | undefined, limit: number) => readonly Item[],
  idOf: (item: Item) => Id,
  { after, limit = 50 }: { readonly after?: Id; readonly limit?: number },
): Page<Item, Id> {
  const pageLimit = Math.min(limit, MAX_PAGE_LIMIT);
  const rows = select(after, pageLimit + 1);
  const last = rows[pageLimit - 1];
  return rows.length > pageLimit && last !== undefined
    ? { items: rows.slice(0, pageLimit), next: idOf(last) }
    : { items: rows, next: null };
}
