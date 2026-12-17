// MCP tools of the API 3.4 run drill-down reads (docs/mcp.md): same names, inputs and errors as REST, same handlers.
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { HandlerDeps, UserCaller } from "../../handlers/context.ts";
import { getAttempt, getStageResult, getStep, getWorkflowVersion } from "../../handlers/runDrilldown.ts";
import { getRunTimeline } from "../../handlers/runTimeline.ts";
import { asString } from "../../lib/decode.ts";
import { decodeTimelineQuery } from "../contract/timelineQuery.ts";
import type { ToolRegistrar } from "./readTools.ts";

const UUID = { type: "string", format: "uuid" } as const;
const SLUG = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" } as const;
const VERSION = { type: "string", pattern: "^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$" } as const;
const STAGE_ID = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" } as const;
const STEP_KEY = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}\\.[a-z][a-z0-9.-]{0,127}$" } as const;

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
  tool(
    "get_stage_result",
    "Stored result of one stage, with its result_kind: synthesis, blocked_report or none (GET /runs/{run_id}/stages/{stage_id}/result).",
    objectSchema({ run_id: UUID, stage_id: STAGE_ID }, ["run_id", "stage_id"]),
    async (args) => getStageResult(deps, user, asString(args["run_id"], "run_id"), asString(args["stage_id"], "stage_id")),
  );
  tool(
    "get_step",
    "One step with its instruction content (PLAN and REPLAN steps; null for DECLARED), its newest 200 attempts and their total (GET /runs/{run_id}/steps/{step_id}).",
    objectSchema({ run_id: UUID, step_id: STEP_KEY }, ["run_id", "step_id"]),
    async (args) => getStep(deps, user, asString(args["run_id"], "run_id"), asString(args["step_id"], "step_id")),
  );
  tool(
    "get_attempt",
    "One attempt of the caller's task (never by worker) with its result_md (GET /attempts/{attempt_id}).",
    objectSchema({ attempt_id: UUID }, ["attempt_id"]),
    async (args) => getAttempt(deps, user, asString(args["attempt_id"], "attempt_id")),
  );
  tool(
    "get_workflow_version",
    "A cached workflow version: slug, version, hash, description and index as stored; any authenticated user may read it (GET /workflows/{slug}/versions/{version}).",
    objectSchema({ slug: SLUG, version: VERSION }, ["slug", "version"]),
    async (args) => getWorkflowVersion(deps, user, asString(args["slug"], "slug"), asString(args["version"], "version")),
  );
}
