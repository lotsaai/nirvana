#!/usr/bin/env bun
import { parseArgs } from "node:util";
import {
  type AdminMethod,
  commentId,
  createWireClient,
  idempotencyKey,
  jobId,
  parseDef,
  RefusalError,
  type WireClient,
  workerId,
} from "@nirvana/wire";

const USAGE = {
  job_create: "<params-file|->       Create a job. Read JobCreateParams JSON from a file or stdin (-).",
  job_get: "<job-id>             Show a job and all execution attempts.",
  job_list: "[--after ID] [--limit N]  List jobs.",
  job_cancel: "<job-id>             Request cancellation.",
  job_delete: "<job-id> --force     Delete a queued job that has never been claimed.",
  question_list: "[--after ID] [--limit N]  List unanswered questions.",
  comment_list: "<job-id> [--after ID] [--limit N]  List a job's question and replies.",
  question_reply: "<job-id> <text> [--key UUID]  Answer a question and queue its continuation.",
  reply_resume: "<reply-id> [--key UUID]  Queue a new continuation for an existing reply.",
  worker_add: "<host>               Register a worker. Output contains its one-time token.",
  worker_list: "[--after ID] [--limit N]  List registered workers and their active jobs.",
} satisfies Record<AdminMethod, string>;

const HELP = `Usage: nirvana <command> [arguments]

Set NIRVANA_ADMIN_TOKEN and optionally NIRVANA_CONTROL_URL (default http://127.0.0.1:8787).
Successful results are JSON. For list commands, pass the returned next ID as --after.

${Object.entries(USAGE)
  .map(([method, usage]) => `  ${method} ${usage}`)
  .join("\n")}

Example: printf '%s\\n' '{"title":"Fix tests","prompt":"Fix the failing tests","repo":"https://example.com/org/repo.git","base_ref":"main"}' | nirvana job_create -`;

const PAGE_OPTIONS = { after: { type: "string" }, limit: { type: "string" } } as const;
const KEY_OPTION = { key: { type: "string" } } as const;

function requireArgs(args: readonly string[], count: number, method: AdminMethod): void {
  if (args.length !== count) throw new Error(`Usage: nirvana ${method} ${USAGE[method]}`);
}

function pageLimit(input: string | undefined): number | undefined {
  if (input === undefined) return;
  const limit = Number(input);
  if (!/^\d+$/u.test(input) || !Number.isSafeInteger(limit) || limit <= 0) throw new Error("--limit must be a positive integer");
  return limit;
}

async function run(client: WireClient<AdminMethod>, method: AdminMethod, args: string[]): Promise<object> {
  switch (method) {
    case "job_list":
    case "question_list":
    case "worker_list":
    case "comment_list": {
      const { values, positionals } = parseArgs({ args, options: PAGE_OPTIONS, allowPositionals: true });
      requireArgs(positionals, method === "comment_list" ? 1 : 0, method);
      const { after } = values;
      const limit = pageLimit(values.limit);
      const page = limit === undefined ? {} : { limit };
      switch (method) {
        case "job_list":
          return client.call(method, after === undefined ? page : { ...page, after: jobId(after) });
        case "worker_list":
          return client.call(method, after === undefined ? page : { ...page, after: workerId(after) });
        case "question_list":
          return client.call(method, after === undefined ? page : { ...page, after: commentId(after) });
        default:
          return client.call(method, {
            ...page,
            job_id: jobId(positionals[0] ?? ""),
            ...(after === undefined ? {} : { after: commentId(after) }),
          });
      }
    }
    case "question_reply":
    case "reply_resume": {
      const { values, positionals } = parseArgs({ args, options: KEY_OPTION, allowPositionals: true });
      requireArgs(positionals, method === "question_reply" ? 2 : 1, method);
      const key = values.key === undefined ? {} : { key: idempotencyKey(values.key) };
      return method === "question_reply"
        ? client.call(method, { ...key, job_id: jobId(positionals[0] ?? ""), text: positionals[1] ?? "" })
        : client.call(method, { ...key, reply_id: commentId(positionals[0] ?? "") });
    }
    case "job_delete": {
      const { values, positionals } = parseArgs({ args, options: { force: { type: "boolean" } }, allowPositionals: true });
      requireArgs(positionals, 1, method);
      if (!values.force) throw new Error("job_delete requires --force");
      return client.call(method, { job_id: jobId(positionals[0] ?? "") });
    }
    case "job_create":
    case "job_get":
    case "job_cancel":
    case "worker_add": {
      const { positionals } = parseArgs({ args, allowPositionals: true });
      requireArgs(positionals, 1, method);
      const input = positionals[0] ?? "";
      switch (method) {
        case "job_create": {
          const json = await (input === "-" ? Bun.stdin : Bun.file(input)).text();
          return client.call(method, parseDef("JobCreateParams", json));
        }
        case "job_get":
        case "job_cancel":
          return client.call(method, { job_id: jobId(input) });
        default:
          return client.call(method, { host: input });
      }
    }
  }
}

function isMethod(method: string): method is AdminMethod {
  return Object.hasOwn(USAGE, method);
}

try {
  const [method, ...args] = process.argv.slice(2);
  if (
    !method ||
    method === "help" ||
    method === "--help" ||
    method === "-h" ||
    (args.length === 1 && (args[0] === "--help" || args[0] === "-h"))
  ) {
    console.log(HELP);
  } else {
    if (!isMethod(method)) throw new Error(`Unrecognized command: ${method}. Run nirvana --help.`);
    const token = process.env.NIRVANA_ADMIN_TOKEN;
    if (!token?.trim()) throw new Error("Set NIRVANA_ADMIN_TOKEN before running admin commands");
    const base = URL.parse(process.env.NIRVANA_CONTROL_URL ?? "http://127.0.0.1:8787");
    if (!base || (base.protocol !== "http:" && base.protocol !== "https:") || base.username || base.password) {
      throw new Error("NIRVANA_CONTROL_URL must be an HTTP(S) URL without credentials");
    }
    const url = new URL("/rpc", base);
    const client = createWireClient<AdminMethod>(async (body) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
      return response.text();
    });
    console.log(JSON.stringify(await run(client, method, args), null, 2));
  }
} catch (error) {
  if (error instanceof RefusalError) {
    console.error(JSON.stringify(error.refusal));
  } else {
    console.error(`nirvana: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exitCode = 1;
}
