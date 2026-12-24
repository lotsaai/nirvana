#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { treaty } from "@elysiajs/eden";
import type { App } from "@nirvana/nirvanad";
import { JOB_STATUS, parseId, type CommentId, type ExecutionId, type Id, type JobId, type Model } from "@nirvana/nirvanad/model";

// `nirvana`: a thin admin client. Output is one JSON object, except for a transcript, which is printed as stored.
// Exit 0 on success, 1 on a refused request, 2 on bad usage.
// Environment: NIRVANA_ADMIN_TOKEN (required), NIRVANA_URL (default http://127.0.0.1:7878).

const USAGE = `usage:
  nirvana job create --title T --prompt P --repo R [--base-ref REF] [--target-pr URL | --target-branch B]
                     [--tag NAME=VALUE[,VALUE]]... [--priority N] [--weight N] [--idle-timeout SECONDS] [--key K]
  nirvana job get|cancel|delete|comments <job-id>
  nirvana job list [--status S]
  nirvana job reply <job-id> --text T [--key K]
  nirvana job resume <reply-id> [--key K]
  nirvana questions
  nirvana worker add --host H
  nirvana worker list
  nirvana transcript <job-id> | --execution <execution-id>`;

class Usage extends Error {}

const string = { type: "string" } as const;
const parse = (args: string[]) => {
  try {
    return parseArgs({
      args,
      allowPositionals: true,
      options: {
        title: string,
        prompt: string,
        repo: string,
        "base-ref": string,
        "target-pr": string,
        "target-branch": string,
        tag: { type: "string", multiple: true },
        priority: string,
        weight: string,
        "idle-timeout": string,
        key: string,
        status: string,
        text: string,
        host: string,
        execution: string,
      },
    });
  } catch (e) {
    throw new Usage((e as Error).message);
  }
};

const integer = (v: string | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  if (!/^\d+$/u.test(v)) throw new Usage(`--${name} must be a whole number`);
  return Number(v);
};
const need = (v: string | undefined, name: string): string => {
  if (!v) throw new Usage(`${name} is required`);
  return v;
};
function idOf<T extends Id>(v: string | undefined, name: string): T {
  const id = parseId<T>(need(v, name));
  if (!id) throw new Usage(`${name} must be a UUID v7`);
  return id;
}

/** A tag that is given more than once accepts the values of all. */
function requiredTags(tags: string[]): { [name: string]: string[] } {
  const accepted: { [name: string]: string[] } = {};
  for (const t of tags) {
    const at = t.indexOf("=");
    if (at < 1) throw new Usage(`--tag ${t} must be NAME=VALUE`);
    const name = t.slice(0, at);
    accepted[name] = [...(accepted[name] ?? []), ...t.slice(at + 1).split(",")];
  }
  return accepted;
}

/** Print the answer or the refusal. */
function print(r: { data: object | null; error: { value: object | string } | null }): number {
  console.log(JSON.stringify(r.error ? r.error.value : r.data));
  return r.error ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const { positionals, values: v } = parse(argv);
  const [command, sub, arg] = positionals;
  const token = need(process.env.NIRVANA_ADMIN_TOKEN, "NIRVANA_ADMIN_TOKEN");
  const api = treaty<App>(process.env.NIRVANA_URL || "http://127.0.0.1:7878", {
    headers: { authorization: `Bearer ${token}` },
    parseDate: false,
  });
  const job = () => api.jobs({ id: idOf<JobId>(arg, "the job id") });

  switch (command === "transcript" || command === "questions" ? command : `${command} ${sub}`) {
    case "job create": {
      const target_pr = v["target-pr"];
      const target_branch = v["target-branch"];
      if (target_pr && target_branch) throw new Usage("--target-pr and --target-branch exclude each other");
      const options = {
        key: v.key,
        title: need(v.title, "--title"),
        prompt: need(v.prompt, "--prompt"),
        repo: need(v.repo, "--repo"),
        required_tags: requiredTags(v.tag ?? []),
        priority: integer(v.priority, "priority"),
        weight: integer(v.weight, "weight"),
        idle_timeout: integer(v["idle-timeout"], "idle-timeout"),
      };
      const base_ref = v["base-ref"];
      return print(
        await api.jobs.post(
          target_pr ? { ...options, base_ref, target_pr } : { ...options, base_ref: need(base_ref, "--base-ref"), target_branch },
        ),
      );
    }
    case "job get":
      return print(await job().get());
    case "job cancel":
      return print(await job().patch({ status: "cancelled" }));
    case "job delete": {
      const { error } = await job().delete();
      if (error) return print({ data: null, error });
      return 0;
    }
    case "job comments":
      return print(await job().comments.get());
    case "job reply":
      return print(await job().comments.post({ text: need(v.text, "--text"), key: v.key }));
    case "job resume":
      return print(await api.comments({ id: idOf<CommentId>(arg, "the reply id") }).jobs.post({ key: v.key }));
    case "job list": {
      const status = JOB_STATUS.find((s) => s === v.status);
      if (v.status !== undefined && status === undefined) throw new Usage(`--status must be one of ${JOB_STATUS.join(", ")}`);
      const jobs: Model["jobList"]["jobs"] = [];
      for (let after: JobId | undefined; ;) {
        const { data, error } = await api.jobs.get({ query: { status, after, limit: 200 } });
        if (error) return print({ data: null, error });
        jobs.push(...data.jobs);
        if (data.next === null) return print({ data: { jobs }, error: null });
        after = data.next;
      }
    }
    case "questions":
      return print(await api.questions.get());
    case "worker add":
      return print(await api.workers.post({ host: need(v.host, "--host") }));
    case "worker list":
      return print(await api.workers.get());
    case "transcript": {
      const of = v.execution
        ? api.executions({ execution_id: idOf<ExecutionId>(v.execution, "--execution") })
        : api.jobs({ id: idOf<JobId>(sub, "the job id") });
      const { data, error } = await of.transcript.get();
      if (error) return print({ data: null, error });
      process.stdout.write(await Bun.zstdDecompress(data));
      return 0;
    }
    default:
      throw new Usage("unknown command");
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (e) {
  console.error(e instanceof Usage ? `${e.message}\n${USAGE}` : (e as Error).message);
  process.exitCode = e instanceof Usage ? 2 : 1;
}
