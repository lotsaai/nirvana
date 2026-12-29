import { expect, test } from "bun:test";
import { httpUrl, parseAddress, positiveInteger, required } from "../src/index.ts";

test("a variable that is missing or empty is named", () => {
  for (const env of [{}, { NAME: "" }]) expect(() => required(env, "NAME")).toThrow("NAME is not set");
  expect(required({ NAME: "value" }, "NAME")).toBe("value");
});

test.each(["0", "-1", "1.5", "01", "1e3", " 1", "", "11"])("%p is no integer from 1 to 10", (text) => {
  expect(() => positiveInteger({ NAME: text }, "NAME", 5, 10)).toThrow("NAME is not an integer from 1 to 10");
});

test("an integer has a fallback, and its limits are included", () => {
  expect(positiveInteger({}, "NAME", 5, 10)).toBe(5);
  for (const value of [1, 10]) expect(positiveInteger({ NAME: String(value) }, "NAME", 5, 10)).toBe(value);
});

test("an address is host:port, also with an IPv6 host", () => {
  const address = (text: string) => parseAddress({ NAME: text }, "NAME", "127.0.0.1:8787");
  expect(parseAddress({}, "NAME", "127.0.0.1:8787")).toEqual({ hostname: "127.0.0.1", port: 8787 });
  expect(address("localhost:0")).toEqual({ hostname: "localhost", port: 0 });
  expect(address("[::1]:65535")).toEqual({ hostname: "::1", port: 65_535 });
  for (const wrong of ["127.0.0.1", "::1:80", "host:65536", ":80", ""]) expect(() => address(wrong)).toThrow("NAME is not host:port");
});

test("only an HTTP URL is one", () => {
  for (const url of ["http://a.test", "https://a.test/x"]) expect(httpUrl({ NAME: url }, "NAME")).toBe(url);
  for (const wrong of ["nowhere", "ftp://a.test"]) expect(() => httpUrl({ NAME: wrong }, "NAME")).toThrow("NAME is not an HTTP URL");
  expect(() => httpUrl({}, "NAME")).toThrow("NAME is not set");
});
