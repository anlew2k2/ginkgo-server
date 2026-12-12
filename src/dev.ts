// The server process (`pnpm dev`, `pnpm start`, the docker image): the app's fetch handler served by node:http on
// PORT (default 3000).
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createApp } from "./app.ts";
import { loadConfig } from "./config/env.ts";

const app = createApp({ config: loadConfig(process.env) });
const port = Number(process.env["PORT"] ?? "3000");

async function readAll(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  return Buffer.concat(chunks);
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const headers = new Headers();
  for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
    headers.append(req.rawHeaders[index] ?? "", req.rawHeaders[index + 1] ?? "");
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  return new Request(`http://${req.headers.host ?? `localhost:${port}`}${req.url ?? "/"}`, {
    method,
    headers,
    body: hasBody ? new Uint8Array(await readAll(req)) : null,
  });
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, [...response.headers.entries()].flat());
  if (response.body !== null) {
    for await (const chunk of response.body) res.write(chunk);
  }
  res.end();
}

const server = createServer((req, res) => {
  toRequest(req)
    .then(async (request) => app.fetch(request))
    .then(async (response) => send(res, response))
    .catch((error: unknown) => {
      console.error(`dev server: ${error instanceof Error ? error.message : "unknown error"}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
});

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
