import psList from "ps-list";
import { signalProcess } from "./identity.ts";

/** The processes below this one: its children, theirs, and so on. One that has lost its parent is not found. */
export async function descendantsOf(root: number): Promise<number[]> {
  const children = Map.groupBy(await psList({ all: false }), ({ ppid }) => ppid);
  const found = new Set<number>();
  const todo = [root];
  for (let parent = todo.pop(); parent !== undefined; parent = todo.pop()) {
    for (const { pid } of children.get(parent) ?? []) {
      if (pid === root || found.has(pid)) continue;
      found.add(pid);
      todo.push(pid);
    }
  }
  return [...found];
}

/** Kills a process and everything below it, and no process group. Twice: one can be started between the look and the kill. */
export async function killTree(root: number): Promise<void> {
  for (let round = 0; round < 2; round += 1) {
    for (const pid of [...(await descendantsOf(root)), root]) signalProcess(pid, "SIGKILL");
  }
}
