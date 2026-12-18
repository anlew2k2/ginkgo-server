// MCP JSON-RPC over /mcp for tests: one request, the parsed reply (JSON or the first SSE data line).
import type { Harness } from "./harness.ts";

export interface RpcResult {
  status: number;
  message: any;
}

export async function rpc(h: Harness, token: string | null, method: string, params: unknown, extraHeaders: Record<string, string> = {}): Promise<RpcResult> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "mcp-protocol-version": "2025-06-18",
    ...extraHeaders,
  };
  if (token !== null) headers["authorization"] = `Bearer ${token}`;
  const response = await h.app.fetch(
    new Request("http://server.test/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }),
  );
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
    const data = text.split("\n").find((line) => line.startsWith("data:"));
    return { status: response.status, message: data === undefined ? null : JSON.parse(data.slice(5)) };
  }
  return { status: response.status, message: text.length === 0 ? null : JSON.parse(text) };
}

export interface ToolResult {
  isError: boolean;
  // Tests read fields freely: the structured content on success, the REST Error body on failure.
  body: any;
}

/** Calls one MCP tool. */
export async function callTool(h: Harness, token: string, name: string, args: Record<string, unknown>): Promise<ToolResult> {
  const reply = await rpc(h, token, "tools/call", { name, arguments: args });
  const result = reply.message?.result;
  if (result === undefined) throw new Error(`tools/call ${name}: no result: ${JSON.stringify(reply.message)}`);
  if (result.isError === true) {
    // A tool error carries the REST Error body; the SDK's own input validation answers plain text.
    const text = String(result.content[0].text);
    return { isError: true, body: text.startsWith("{") ? JSON.parse(text) : { text } };
  }
  return { isError: false, body: result.structuredContent };
}
