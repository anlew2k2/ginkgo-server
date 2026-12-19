// node:http → fetch adapter of the server process. It caps the request body while reading it (R-18): a body beyond
// MAX_BODY_BYTES is never buffered whole, so an unauthenticated client cannot make the server hold an unbounded body
// before authentication and the transport's own 413 check run.
import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { MAX_BODY_BYTES } from "../../domain/contract.ts";
import { ApiError } from "../../domain/errors.ts";
import { errorResponse } from "../contract/responses.ts";

export type FetchHandler = (request: Request) => Promise<Response>;

/** The body, or null when it exceeds `limit` bytes (declared or actual); reading stops at the first byte beyond. */
export async function readCapped(req: IncomingMessage, limit: number): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"] ?? "0");
  if (Number.isFinite(declared) && declared > limit) return null;
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buffer.byteLength;
    if (total > limit) return null;
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, [...response.headers.entries()].flat());
  if (response.body !== null) {
    for await (const chunk of response.body) res.write(chunk);
  }
  res.end();
}

function tooLarge(limit: number): Response {
  return errorResponse(new ApiError("PAYLOAD_TOO_LARGE", `request body exceeds ${limit} bytes`));
}

/** A node:http listener that serves `fetch`, answering 413 for an oversized body without calling it. */
export function nodeListener(fetch: FetchHandler, options: { port: number; maxBodyBytes?: number }): RequestListener {
  const limit = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const headers = new Headers();
    for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
      headers.append(req.rawHeaders[index] ?? "", req.rawHeaders[index + 1] ?? "");
    }
    const method = req.method ?? "GET";
    const hasBody = method !== "GET" && method !== "HEAD";
    const body = hasBody ? await readCapped(req, limit) : null;
    if (hasBody && body === null) {
      // Close the connection: the rest of the oversized body is not read.
      res.setHeader("connection", "close");
      await send(res, tooLarge(limit));
      req.destroy();
      return;
    }
    const request = new Request(`http://${req.headers.host ?? `localhost:${options.port}`}${req.url ?? "/"}`, {
      method,
      headers,
      body: body === null ? null : new Uint8Array(body),
    });
    await send(res, await fetch(request));
  };
  return (req, res) => {
    handle(req, res).catch((error: unknown) => {
      console.error(`server: ${error instanceof Error ? error.message : "unknown error"}`);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  };
}
