import { expect, test } from "bun:test";
import { assertUuidV7, isUuidV7, newId } from "../src/index.ts";

test("generated ids are valid, unique UUID v7", () => {
  const ids = Array.from({ length: 1000 }, newId);
  expect(new Set(ids).size).toBe(1000);
  expect(ids.every(isUuidV7)).toBe(true);
});

test("rejects v4, uppercase, no hyphens, bad version or variant, junk", () => {
  const id = newId();
  const bad = [
    crypto.randomUUID(),
    id.toUpperCase(),
    id.replace(/-/gu, ""),
    `${id.slice(0, 14)}4${id.slice(15)}`,
    `${id.slice(0, 19)}c${id.slice(20)}`,
    "x",
    "",
    `${id}0`,
  ];
  for (const b of bad) expect(isUuidV7(b)).toBe(false);
  expect(isUuidV7(undefined)).toBe(false);
  expect(isUuidV7(7)).toBe(false);
  expect(() => assertUuidV7(bad[0], "task id")).toThrow(/task id must be a lowercase UUID v7/u);
  expect(assertUuidV7(id)).toBe(id);
});
