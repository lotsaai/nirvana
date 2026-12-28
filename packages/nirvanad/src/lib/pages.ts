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

/** The first `limit` items in id order whose id is greater than `after`. */
export function pageOf<Item, Id extends string>(
  all: Iterable<Item>,
  idOf: (item: Item) => Id,
  { after, limit = 50 }: { readonly after?: Id; readonly limit?: number },
): Page<Item, Id> {
  const rest = [...all].filter((item) => after === undefined || idOf(item) > after).toSorted((a, b) => compareIds(idOf(a), idOf(b)));
  const items = rest.slice(0, limit);
  const last = items.at(-1);
  return { items, next: last !== undefined && rest.length > items.length ? idOf(last) : null };
}
