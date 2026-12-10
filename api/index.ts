// Vercel entry (Node.js runtime): one web-standard fetch handler behind the rewrites of vercel.json.
import { waitUntil } from "@vercel/functions";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config/env.ts";

const app = createApp({ config: loadConfig(process.env), background: (work) => waitUntil(work) });

export default {
  fetch: app.fetch,
};
