// The server process (`pnpm dev`, `pnpm start`, the docker image): the app's fetch handler served by node:http on
// PORT (default 3000), with the request body capped while it is read (transports/rest/nodeAdapter.ts).
import { createServer } from "node:http";
import { createApp } from "./app.ts";
import { loadConfig } from "./config/env.ts";
import { nodeListener } from "./transports/rest/nodeAdapter.ts";

const app = createApp({ config: loadConfig(process.env) });
const port = Number(process.env["PORT"] ?? "3000");

const server = createServer(nodeListener(async (request) => app.fetch(request), { port }));

server.listen(port, () => console.log(`ginkgo-server listening on http://localhost:${port}`));

function shutdown(): void {
  server.close(() => {
    app.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
