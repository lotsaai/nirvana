import { z } from "zod";
import { isUuidV7 } from "./ids.ts";
import type { Json } from "./json.ts";
import { validateBaseRef } from "./ref.ts";

// Wire frames: JSON text over the WebSocket on /ws, discriminated on `t`. No version negotiation.
// Requests carry a client-generated `rid` (UUID v7) and get exactly one `{t:"res", rid, ...}`.

export const MAX_STRING_BYTES = 128 * 1024; // per string leaf of an event payload
export const MAX_EVENT_BYTES = 256 * 1024; // whole encoded event
export const MAX_BATCH_EVENTS = 100;
export const MAX_TOKEN_CHARS = 256; // hello.token
export const MAX_FRAME_BYTES = 4 * 1024 * 1024; // server maxPayloadLength

const id = z.string().refine(isUuidV7, "must be a lowercase UUID v7");
const text = (max: number) => z.string().min(1).max(max);
const tags = z.array(text(64)).max(32);
const RUNNER = z.enum(["claude", "pi"]);
const TASK_RUNNER = z.enum(["claude", "pi", "any"]);
const TASK_STATUS = z.enum(["queued", "leased", "running", "waiting", "done", "failed", "cancelled"]);

/**
 * Opaque JSON from the wire: checked iteratively (a deep value cannot overflow the stack) and passed through as the
 * same object, never rebuilt, so keys like `__proto__` survive untouched.
 */
function isJson(value: Json): boolean {
  const stack: Json[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (v === null || typeof v === "string" || typeof v === "boolean") continue;
    if (typeof v === "number") {
      if (!Number.isFinite(v)) return false;
    } else if (Array.isArray(v)) {
      for (const item of v) stack.push(item);
    } else if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      for (const item of Object.values(v)) stack.push(item);
    } else return false;
  }
  return true;
}
// The input is untyped here; isJson is the check that makes the cast true.
const jsonValue = z.custom<Json>((v) => isJson(v as Json), "must be JSON");

/** True when no string leaf in the value is longer than `max` bytes (iterative, so a deep payload cannot overflow the stack). */
function stringsFit(value: Json, max: number): boolean {
  const stack: Json[] = [value];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") {
      if (v.length > max || Buffer.byteLength(v) > max) return false;
    } else if (Array.isArray(v)) stack.push(...v);
    else if (v !== null && typeof v === "object") stack.push(...Object.values(v), ...Object.keys(v));
  }
  return true;
}

const Event = z
  .strictObject({
    id,
    ts: text(64),
    type: text(64),
    // JSON null (or a missing payload) is not a payload: the column is NOT NULL, so one would wedge the session.
    payload: jsonValue.refine((v) => v !== null, "payload must not be null"),
  })
  .refine((e) => stringsFit(e.payload, MAX_STRING_BYTES), "a string in the payload exceeds 128 KiB")
  .refine((e) => Buffer.byteLength(JSON.stringify(e) ?? "") <= MAX_EVENT_BYTES, "event exceeds 256 KiB");
export type EventItem = z.infer<typeof Event>;

export const Workspace = z
  .object({
    driver: text(32),
    path: text(4096),
    branch: text(512),
    repoPath: text(4096),
    baseSha: text(64),
    baseRef: text(512),
  })
  .catchall(jsonValue);

// ---- hello (first frame, both roles)

export const HelloFrame = z.discriminatedUnion("role", [
  z.strictObject({ t: z.literal("hello"), role: z.literal("admin"), token: text(MAX_TOKEN_CHARS) }),
  z.strictObject({
    t: z.literal("hello"),
    role: z.literal("worker"),
    token: text(MAX_TOKEN_CHARS),
    tags,
    runners: z.array(RUNNER).max(2),
    capacity: z.strictObject({ slots: z.number().int().min(1).max(1024) }),
    version: z.string().max(64).default(""),
    /**
     * Sessions the worker still has locally, each with its outbox event ids not yet acknowledged; the reply says which
     * of those ids the server has stored.
     */
    sessions: z
      .array(z.strictObject({ session_id: id, unacked: z.array(id) }))
      .max(1000)
      .default([]),
  }),
]);
export type Hello = z.infer<typeof HelloFrame>;

// ---- worker -> control plane (after hello)

export const WorkerFrame = z.discriminatedUnion("t", [
  z.strictObject({ t: z.literal("heartbeat") }),
  z.strictObject({ t: z.literal("claim"), rid: id, task_id: id }),
  z.strictObject({ t: z.literal("lease_renew"), rid: id, task_id: id, lease_id: id }),
  z.strictObject({
    t: z.literal("session_open"),
    rid: id,
    session_id: id,
    task_id: id,
    lease_id: id,
    runner: RUNNER,
    workspace: Workspace.nullable(),
  }),
  z.strictObject({
    t: z.literal("session_events"),
    session_id: id,
    lease_id: id,
    events: z.array(Event).min(1).max(MAX_BATCH_EVENTS),
  }),
  z.strictObject({ t: z.literal("decline"), task_id: id, reason: text(500) }),
]);
export type WorkerMessage = z.infer<typeof WorkerFrame>;

// ---- admin -> control plane (after hello)

const target = {
  task_id: id.optional(),
  session_id: id.optional(),
};
const oneTarget = (o: { task_id?: string | undefined; session_id?: string | undefined }) =>
  (o.task_id === undefined) !== (o.session_id === undefined);

export const AdminFrame = z.discriminatedUnion("t", [
  z.strictObject({
    t: z.literal("task.create"),
    rid: id,
    id: id.optional(),
    title: text(300),
    prompt: text(200_000),
    repo: text(4096),
    base_ref: text(512)
      .refine((s) => validateBaseRef(s).ok, "invalid base ref")
      .optional(),
    required_tags: tags.optional(),
    runner: TASK_RUNNER.optional(),
  }),
  z.strictObject({ t: z.literal("task.get"), rid: id, task_id: id }),
  z.strictObject({
    t: z.literal("task.list"),
    rid: id,
    status: TASK_STATUS.optional(),
    limit: z.number().int().min(1).max(200).optional(),
    after: z.strictObject({ created_at: z.number().int(), id }).optional(),
  }),
  z.strictObject({ t: z.literal("task.cancel"), rid: id, task_id: id }),
  z.strictObject({
    t: z.literal("worker.add"),
    rid: id,
    host: text(255).optional(),
    tags,
    runners: z.array(RUNNER).max(2),
    capacity: z.strictObject({ slots: z.number().int().min(1).max(1024) }),
  }),
  z
    .strictObject({
      t: z.literal("transcript.read"),
      rid: id,
      ...target,
      after_id: id.optional(),
      limit: z.number().int().min(1).max(1000).optional(),
    })
    .refine(oneTarget, "exactly one of task_id and session_id"),
  z
    .strictObject({
      t: z.literal("transcript.follow"),
      rid: id,
      ...target,
      after_id: id.optional(),
    })
    .refine(oneTarget, "exactly one of task_id and session_id"),
]);
export type AdminMessage = z.infer<typeof AdminFrame>;

export const WORKER_FRAME_TYPES: ReadonlySet<string> = new Set(WorkerFrame.def.options.map((o) => o.shape.t.value));
export const ADMIN_FRAME_TYPES: ReadonlySet<string> = new Set(AdminFrame.def.options.map((o) => o.shape.t.value));

// ---- control plane -> client. Clients parse leniently: unknown extra fields pass through.

const TaskSpecSchema = z.looseObject({
  id,
  title: z.string(),
  prompt: z.string(),
  repo: z.string(),
  base_ref: z.string(),
  runner: TASK_RUNNER,
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export const ServerFrame = z.discriminatedUnion("t", [
  z.looseObject({
    t: z.literal("hello_ok"),
    role: z.enum(["admin", "worker"]),
    worker_id: id.optional(),
    lease_ttl_ms: z.number().optional(),
    stored: z.record(id, z.array(id)).optional(),
    leases: z
      .array(
        z.looseObject({
          lease_id: id,
          task_id: id,
          session_id: id.nullable(),
          expires_at: z.number(),
          task: TaskSpecSchema,
        }),
      )
      .optional(),
  }),
  z.looseObject({ t: z.literal("hb_ack") }),
  z.object({ t: z.literal("res"), rid: id, ok: z.boolean(), reason: z.string().optional() }).catchall(jsonValue),
  z.looseObject({ t: z.literal("ack"), session_id: id, ids: z.array(id) }),
  z.looseObject({ t: z.literal("nack"), session_id: id, reason: z.string() }),
  z.looseObject({
    t: z.literal("task_offer"),
    task_id: id,
    title: z.string(),
    runner: TASK_RUNNER,
    required_tags: z.array(z.string()),
  }),
  z.looseObject({ t: z.literal("cancel"), task_id: id, lease_id: id }),
  z.looseObject({
    t: z.literal("event"),
    session_id: id,
    id,
    ts: z.string(),
    type: z.string(),
    payload: jsonValue,
  }),
  z.looseObject({ t: z.literal("follow_end"), session_id: id, reason: z.string() }),
  z.looseObject({ t: z.literal("error"), reason: z.string(), detail: z.string().optional(), rid: id.optional() }),
]);
export type ServerMessage = z.infer<typeof ServerFrame>;

/** The terminal item of a session: type `result`, the last item stored. */
export const ResultPayload = z.looseObject({ status: z.enum(["completed", "failed", "aborted"]) });

// Close codes the server uses.
export const CLOSE = { AUTH: 4401, FORBIDDEN: 4403, SUPERSEDED: 4409, SLOW: 4413 } as const;
