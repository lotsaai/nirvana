import { existsSync, readFileSync } from "node:fs";
import type { AgentKind, AgentSessionId } from "@nirvana/agents";
import { compile, parseAs, refTo } from "@nirvana/wire";
import { replaceFile } from "./lib/files.ts";

interface NativeSession {
  readonly agent: AgentKind;
  readonly directory: string;
  readonly session: AgentSessionId;
}

const SESSION_ID = /^[\w-]+$/u;
const sessionRule = compile<NativeSession>({
  type: "object",
  additionalProperties: false,
  required: ["agent", "directory", "session"],
  properties: {
    agent: { enum: ["claude", "pi"] },
    directory: refTo("NonEmptyString"),
    session: { type: "string", pattern: SESSION_ID.source },
  },
});

export function rememberSession(staged: string, session: NativeSession): void {
  replaceFile(`${staged}.json`, JSON.stringify(session));
}

export function nativeSession(staged: string): NativeSession | null {
  const path = `${staged}.json`;
  return existsSync(path) ? parseAs("native session record", sessionRule, readFileSync(path, "utf8")) : null;
}

export function stagedFiles(directory: string): AsyncIterable<string> | Iterable<string> {
  return existsSync(directory) ? new Bun.Glob("**/*").scan({ cwd: directory, dot: true }) : [];
}
