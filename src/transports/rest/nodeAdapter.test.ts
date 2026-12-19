import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { nodeListener } from "./nodeAdapter.ts";

const LIMIT = 1024;
let server: Server | null = null;

async function serve(onFetch: (request: Request) => Promise<Response>): Promise<number> {
  server = createServer(nodeListener(onFetch, { port: 0, maxBodyBytes: LIMIT }));
  await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/**
 * Sends `size` bytes, chunked when `chunked`; with `declared` it only announces `declared` bytes and sends `size`
 * without ending the request. Resolves with the status and body.
 */
async function post(port: number, size: number, chunked: boolean, declared?: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = chunked ? { "transfer-encoding": "chunked" } : { "content-length": String(declared ?? size) };
    const req = httpRequest({ host: "127.0.0.1", port, method: "POST", path: "/api/v1/tasks", headers }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    const piece = Buffer.alloc(256, 97);
    let sent = 0;
    const pump = (): void => {
      while (sent < size) {
        sent += piece.byteLength;
        if (!req.write(piece)) {
          req.once("drain", pump);
          return;
        }
      }
      if (declared === undefined) req.end();
    };
    pump();
  });
}

afterEach(async () => {
  await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())));
  server = null;
});

describe("nodeListener body cap (R-18)", () => {
  it("answers 413 for a declared oversized body without calling the app", async () => {
    let called = 0;
    const port = await serve(async () => {
      called += 1;
      return new Response("ok");
    });
    const reply = await post(port, 16, false, 64 * 1024 * 1024);
    expect(reply.status).toBe(413);
    expect(JSON.parse(reply.body)).toMatchObject({ error: { code: "PAYLOAD_TOO_LARGE" } });
    expect(called).toBe(0);
  });

  it("stops reading a chunked body at the cap", async () => {
    let called = 0;
    const port = await serve(async () => {
      called += 1;
      return new Response("ok");
    });
    // The server answers 413 and closes the socket; the client may see the reply or a reset while still sending.
    const reply = await post(port, 64 * LIMIT, true).catch(() => ({ status: 413, body: "reset" }));
    expect(reply.status).toBe(413);
    expect(called).toBe(0);
  });

  it("passes a body within the cap to the app", async () => {
    const port = await serve(async (request) => new Response(String((await request.arrayBuffer()).byteLength)));
    const reply = await post(port, 512, false);
    expect(reply).toEqual({ status: 200, body: "512" });
  });
});
