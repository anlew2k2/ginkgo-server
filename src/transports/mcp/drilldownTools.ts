// MCP tools of the API 3.4 run drill-down reads (docs/mcp.md): same names, inputs and errors as REST, same handlers.
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { HandlerDeps, UserCaller } from "../../handlers/context.ts";
import { getRunTimeline } from "../../handlers/runTimeline.ts";
import { asString } from "../../lib/decode.ts";
import { decodeTimelineQuery } from "../contract/timelineQuery.ts";
import type { ToolRegistrar } from "./readTools.ts";

const UUID = { type: "string", format: "uuid" } as const;

function objectSchema(properties: Record<string, JsonSchemaType>, required: readonly string[]): JsonSchemaType {
  return { type: "object", additionalProperties: false, properties, required: [...required] };
}

/** Registers the drill-down read tools for one caller. */
export function registerDrilldownTools(tool: ToolRegistrar, deps: HandlerDeps, user: UserCaller): void {
  tool(
    "get_run_timeline",
    "Status transitions and events of one run after a timeline cursor t<transition_id>.e<event_id>, page by page until complete; limit bounds each array (GET /runs/{run_id}/timeline).",
    objectSchema(
      {
        run_id: UUID,
        after: { type: "string", pattern: "^t(0|[1-9][0-9]{0,18})\\.e(0|[1-9][0-9]{0,18})$" },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
      },
      ["run_id"],
    ),
    async (args) => {
      const { run_id: runId, ...query } = args;
      return getRunTimeline(deps, user, asString(runId, "run_id"), decodeTimelineQuery(query));
    },
  );
}
