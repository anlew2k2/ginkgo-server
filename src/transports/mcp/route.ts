// /mcp: Streamable HTTP, stateless (S3). Origin check, the same Bearer user token as REST, a fresh server per request.
import { createMcpHandler } from "@modelcontextprotocol/server";
import { authenticateUser } from "../../handlers/auth.ts";
import type { HandlerDeps } from "../../handlers/context.ts";
import { errorResponse, json } from "../contract/responses.ts";
import { buildMcpServer } from "./tools.ts";

export interface McpRouteOptions {
  allowedOrigins: readonly string[];
  beforeDb: () => Promise<void>;
}

export function createMcpRoute(deps: HandlerDeps, options: McpRouteOptions): (request: Request) => Promise<Response> {
  return async (request) => {
    const origin = request.headers.get("origin");
    if (origin !== null && !options.allowedOrigins.includes(origin)) {
      return json(403, { error: { code: "UNAUTHORIZED", message: "origin not allowed" } });
    }
    try {
      await options.beforeDb();
      const user = await authenticateUser(deps, request.headers.get("authorization"));
      const handler = createMcpHandler(() => buildMcpServer(deps, user), {
        legacy: "stateless",
        responseMode: "json",
        onerror: (error) => console.warn(`mcp: ${error.message}`),
      });
      try {
        return await handler.fetch(request);
      } finally {
        await handler.close();
      }
    } catch (error) {
      return errorResponse(error);
    }
  };
}
