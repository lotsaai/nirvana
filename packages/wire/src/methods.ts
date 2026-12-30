import type { Validator, XSchema } from "typebox/schema";
import schema from "../../../docs/design/wire-v0.schema.json" with { type: "json" };
import type { AdminMethod, ForgeMethod, MethodName, Params, Result, WorkerMethod } from "./rpc-types.ts";
import { compile, refTo, requireDefName } from "./validators.ts";

interface MethodValidators<M extends MethodName> {
  readonly params: Validator<XSchema, Params<M>>;
  readonly result: Validator<XSchema, Result<M>>;
}

const catalog = schema["x-methods"];

const method = <M extends MethodName>(name: M): MethodValidators<M> => ({
  params: compile<Params<M>>(refTo(requireDefName(catalog[name].params))),
  result: compile<Result<M>>(refTo(requireDefName(catalog[name].result))),
});

export const methods: { readonly [M in MethodName]: MethodValidators<M> } = {
  worker_subscribe: method("worker_subscribe"),
  worker_unsubscribe: method("worker_unsubscribe"),
  lease_acquire: method("lease_acquire"),
  lease_renew: method("lease_renew"),
  job_started: method("job_started"),
  job_publishing: method("job_publishing"),
  job_finished: method("job_finished"),
  job_create: method("job_create"),
  job_get: method("job_get"),
  job_list: method("job_list"),
  job_cancel: method("job_cancel"),
  job_delete: method("job_delete"),
  question_list: method("question_list"),
  comment_list: method("comment_list"),
  question_reply: method("question_reply"),
  reply_resume: method("reply_resume"),
  worker_add: method("worker_add"),
  worker_list: method("worker_list"),
  forge_find_pr: method("forge_find_pr"),
  forge_read_pr: method("forge_read_pr"),
  forge_create_pr: method("forge_create_pr"),
  forge_update_pr: method("forge_update_pr"),
};

const isMethodName = (name: string): name is MethodName => Object.hasOwn(methods, name);

export const METHOD_NAMES: readonly MethodName[] = Object.keys(methods).filter(isMethodName);

export const WORKER_METHODS: readonly WorkerMethod[] = METHOD_NAMES.filter(
  (name): name is WorkerMethod => catalog[name].surface === "worker",
);
export const ADMIN_METHODS: readonly AdminMethod[] = METHOD_NAMES.filter((name): name is AdminMethod => catalog[name].surface === "admin");
export const FORGE_METHODS: readonly ForgeMethod[] = METHOD_NAMES.filter((name): name is ForgeMethod => catalog[name].surface === "forge");
