import type { ProcessIdentity } from "@nirvana/juggler";

const integerAtLeast = (value: number, minimum: number): boolean => Number.isSafeInteger(value) && value >= minimum;

export function isProcessIdentity(value: object): value is ProcessIdentity {
  return (
    Object.keys(value).length === 4 &&
    "pid" in value &&
    typeof value.pid === "number" &&
    integerAtLeast(value.pid, 1) &&
    "group" in value &&
    (value.group === null || (typeof value.group === "number" && integerAtLeast(value.group, 1))) &&
    "start" in value &&
    typeof value.start === "number" &&
    integerAtLeast(value.start, 0) &&
    "startSinceBoot" in value &&
    (value.startSinceBoot === null || (typeof value.startSinceBoot === "number" && integerAtLeast(value.startSinceBoot, 0)))
  );
}
