/** An id that a test makes up. The type is that of the place where it is used. */
export const brand = <T extends string>(value: string): T => value as T;
