/** Whether something would be waited for. Data can have a member of that name too. */
export const isThenable = <T>(value: T): boolean =>
  ((typeof value === "object" && value !== null) || typeof value === "function") && "then" in value && typeof value.then === "function";
