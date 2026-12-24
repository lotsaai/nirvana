import { env } from "cloudflare:workers";

/** The one control object, called through typed RPC. */
export const control = () => env.CONTROL.get(env.CONTROL.idFromName("control"));
