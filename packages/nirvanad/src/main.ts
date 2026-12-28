import { readConfig } from "./config.ts";
import { serve } from "./server.ts";

const server = serve(readConfig(process.env));
console.log(`nirvanad listens on ${server.url.origin}`);
