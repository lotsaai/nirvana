/** A parsed JSON value. */
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const isObject = (v: Json | undefined): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v);

export const parseJson = (text: string): Json => JSON.parse(text);

export function object(v: Json | undefined, what: string): JsonObject {
  if (!isObject(v)) throw new Error(`${what} is not an object`);
  return v;
}

export function string(o: JsonObject, key: string, what: string): string {
  const v = o[key];
  if (typeof v !== "string") throw new Error(`${what} has no ${key}`);
  return v;
}

export function boolean(o: JsonObject, key: string, what: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean") throw new Error(`${what} has no ${key}`);
  return v;
}
