/**
 * The runtime module, with Cloudflare's own types. They are imported because their global form redefines Bun's
 * `Request`, `Response` and streams, which the CLI and the tests in this package use.
 * `Cloudflare.Env` is declared in env.ts.
 */
declare module "cloudflare:workers" {
  import type { DurableObjectState, Rpc } from "@cloudflare/workers-types";

  export const env: Cloudflare.Env;
  export abstract class DurableObject<E = Cloudflare.Env> implements Rpc.DurableObjectBranded {
    [Rpc.__DURABLE_OBJECT_BRAND]: never;
    protected ctx: DurableObjectState;
    protected env: E;
    constructor(ctx: DurableObjectState, env: E);
  }
}
