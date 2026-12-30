import { JSONRPCErrorException, type JSONRPCErrorResponse } from "json-rpc-2.0";
import schema from "../../../docs/design/wire-v0.schema.json" with { type: "json" };
import type { ErrorCode, Refusal } from "./rpc-types.ts";
import type { JobId } from "./types.ts";
import { compile, explain, refTo, requireDefName, WireViolation } from "./validators.ts";

/** docs/design/wire-v0.md, 2.3. */
const HTTP_STATUS = {
  [-32700]: 400,
  [-32600]: 400,
  [-32601]: 404,
  [-32602]: 400,
  [-32603]: 500,
  [-32000]: 401,
  [-32001]: 409,
  [-32002]: 409,
  [-32003]: 412,
  [-32004]: 409,
  [-32005]: 404,
  [-32006]: 404,
  [-32008]: 409,
  [-32009]: 409,
  [-32010]: 409,
  [-32011]: 409,
  [-32020]: 409,
  [-32021]: 409,
} as const satisfies Record<ErrorCode, number>;

export const httpStatus = (code: ErrorCode): 400 | 401 | 404 | 409 | 412 | 500 => HTTP_STATUS[code];

const isErrorCode = (code: number): code is ErrorCode => Object.hasOwn(HTTP_STATUS, code);

export const ERROR_CODES: readonly ErrorCode[] = Object.keys(HTTP_STATUS).map(Number).filter(isErrorCode);

// Every simple reason satisfies SimpleErrorData, so the reason of the code is part of its rule.
const refusals = new Map(
  Object.entries(schema["x-errors"]).map(([code, { reason, data }]) => [
    Number(code),
    compile<Refusal>({
      type: "object",
      additionalProperties: false,
      required: ["code", "message", "data"],
      properties: {
        code: { const: Number(code) },
        message: { type: "string" },
        data: { allOf: [refTo(requireDefName(data)), { properties: { reason: { const: reason } } }] },
      },
    }),
  ]),
);

/** The `error` of a response, checked against the catalog. */
export function checkRefusal(error: JSONRPCErrorResponse["error"]): Refusal {
  const validator = refusals.get(error.code);
  if (!validator) throw new WireViolation(`error ${error.code}: not in x-errors`);
  if (validator.Check(error)) return error;
  throw new WireViolation(`error ${error.code}: ${explain(validator.Errors(error)[1])}`);
}

export class RefusalError extends JSONRPCErrorException {
  readonly refusal: Refusal;

  constructor(refusal: Refusal) {
    super(refusal.message, refusal.code, refusal.data);
    // The constructor of the library makes every instance a plain JSONRPCErrorException.
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = "RefusalError";
    this.refusal = refusal;
  }
}

/** The message defaults to the reason. */
export function refuse<C extends Exclude<ErrorCode, -32008>>(code: C, message?: string): RefusalError {
  const { reason } = schema["x-errors"][`${code}`];
  return new RefusalError(checkRefusal({ code, message: message ?? reason, data: { reason } }));
}

export const refusePrConflict = (conflictJobId: JobId, message = "pr_conflict"): RefusalError =>
  new RefusalError({ code: -32008, message, data: { reason: "pr_conflict", conflict_job_id: conflictJobId } });
