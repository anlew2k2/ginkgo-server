// Composition root: one web-standard fetch handler for /api/v1/* and /mcp, shared by Vercel and local dev.
import { WEBHOOK_TIMEOUT_MS } from "./config/defaults.ts";
import type { ServerConfig } from "./config/env.ts";
import { notFound } from "./domain/errors.ts";
import type { HandlerDeps } from "./handlers/context.ts";
import { createSchemaGuard } from "./handlers/schema.ts";
import { createWorkflowCatalog, type WorkflowCatalog } from "./handlers/workflowCatalog.ts";
import { createWebhookSender } from "./lib/webhook.ts";
import { createPool, type Sql } from "./repositories/db.ts";
import { errorResponse } from "./transports/contract/responses.ts";
import { createMcpRoute } from "./transports/mcp/route.ts";
import { routeRest } from "./transports/rest/router.ts";

export interface AppOptions {
  config: ServerConfig;
  /** An existing pool (tests); otherwise one is created from `config.databaseUrl`. */
  sql?: Sql;
  /** Outbound fetch for the workflow site and webhooks. */
  fetch?: typeof fetch;
  /** Keeps post-response work alive (Vercel `waitUntil`); defaults to fire-and-forget. */
  background?: (work: Promise<void>) => void;
  catalog?: WorkflowCatalog;
}

export interface App {
  fetch: (request: Request) => Promise<Response>;
  deps: HandlerDeps;
  close: () => Promise<void>;
}

const REST_PREFIX = "/api/v1";

export function createApp(options: AppOptions): App {
  const ownsPool = options.sql === undefined;
  const sql = options.sql ?? createPool(options.config.databaseUrl);
  const fetchImpl = options.fetch ?? fetch;
  const deps: HandlerDeps = {
    sql,
    catalog: options.catalog ?? createWorkflowCatalog({ baseUrl: options.config.workflowsUrl, fetch: fetchImpl }),
    workflowsUrl: options.config.workflowsUrl,
    serverCommit: options.config.serverCommit,
    sendWebhook: createWebhookSender(fetchImpl, WEBHOOK_TIMEOUT_MS),
    background: options.background ?? ((work) => void work),
  };
  const schemaGuard = createSchemaGuard(sql);
  const mcp = createMcpRoute(deps, { allowedOrigins: options.config.mcpAllowedOrigins, beforeDb: schemaGuard });

  async function handle(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/mcp") return await mcp(request);
      if (pathname === REST_PREFIX || pathname.startsWith(`${REST_PREFIX}/`)) {
        return await routeRest(deps, request, pathname.slice(REST_PREFIX.length) || "/", schemaGuard);
      }
      throw notFound("route");
    } catch (error) {
      return errorResponse(error);
    }
  }

  return {
    fetch: handle,
    deps,
    close: async () => {
      if (ownsPool) await sql.end({ timeout: 5 });
    },
  };
}
