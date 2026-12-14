/** A parsed JSON value: what `JSON.parse` can return and what `JSON.stringify` round-trips. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
