import { dlopen, read } from "bun:ffi";
import { constants, closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import { must } from "./must.ts";

const LOCK_EX = 2;
const LOCK_NB = 4;
const EWOULDBLOCK = 11;
let libc: ReturnType<typeof loadLibc> | undefined;
function loadLibc() {
  return dlopen(`libc.so.6`, {
    flock: { args: ["i32", "i32"], returns: "i32" },
    __errno_location: { args: [], returns: "ptr" },
  }).symbols;
}

/**
 * One daemon per data directory. The kernel drops the lock when the process ends, however it ends, so there is no stale
 * lock. The file is never deleted: another file of the same name would be another lock. Returns the release.
 */
export function acquireDataLock(dir: string): () => void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "daemon.lock");
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o600);
  const { flock, __errno_location } = (libc ??= loadLibc());
  if (flock(fd, LOCK_EX | LOCK_NB) === 0) return () => closeSync(fd);
  const errno = read.i32(must(__errno_location(), "errno location"));
  closeSync(fd);
  throw new Error(errno === EWOULDBLOCK ? `another daemon already uses ${dir}` : `cannot lock ${path} (errno ${errno})`);
}
