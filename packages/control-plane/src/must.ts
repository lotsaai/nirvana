/** Narrow a value that the surrounding code guarantees is present; a miss is a programmer error, not an expected failure. */
export function must<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`${what} is missing`);
  return value;
}
