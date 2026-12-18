// MCP tools of the API 3.4 run drill-down reads (docs/mcp.md): same names, inputs and errors as REST, same handlers.
// tools/list advertises each tool's constraints, but the tools check their arguments themselves (advertisedSchema.ts)
// with the REST path-parameter rules, so a malformed value answers the REST Error body.
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import { invalidRequest } from "../../domain/errors.ts";
import type { HandlerDeps, UserCaller } from "../../handlers/context.ts";
import { getAttempt, getStageResult, getStep, getWorkflowVersion } from "../../handlers/runDrilldown.ts";
import { getRunTimeline } from "../../handlers/runTimeline.ts";
import type { UnknownRecord } from "../../lib/decode.ts";
import { checkPathParam, type ParamKind } from "../contract/pathParams.ts";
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

/**
 * Checks a tool's arguments: no unknown names, every path parameter present as a string and valid by its kind (the
 * REST rules: 404 or 400), and returns them validated, with the remaining (query) arguments.
 */
function pathArguments(
  args: UnknownRecord,
  params: Record<string, ParamKind>,
  queryNames: readonly string[] = [],
): { path: Record<string, string>; query: UnknownRecord } {
  // Own keys only: `in` would accept names every object inherits (toString, constructor).
  const unknown = Object.keys(args).filter((name) => !Object.hasOwn(params, name) && !queryNames.includes(name));
  if (unknown.length > 0) throw invalidRequest(`unknown arguments: ${unknown.join(", ")}`);
  const path: Record<string, string> = {};
  for (const [name, kind] of Object.entries(params)) {
    const value = args[name];
    if (typeof value !== "string") throw invalidRequest(`${name} is required and must be a string`);
    path[name] = checkPathParam(kind, value);
  }
  return { path, query: Object.fromEntries(Object.entries(args).filter(([name]) => queryNames.includes(name))) };
}

/** Registers the drill-down read tools for one caller; `tool` must leave argument validation to the tool. */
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
      const { path, query } = pathArguments(args, { run_id: "uuid" }, ["after", "limit"]);
      return getRunTimeline(deps, user, path["run_id"] ?? "", decodeTimelineQuery(query));
    },
  );
  tool(
    "get_stage_result",
    "Stored result of one stage, with its result_kind: synthesis, blocked_report or none (GET /runs/{run_id}/stages/{stage_id}/result).",
    objectSchema({ run_id: UUID, stage_id: STAGE_ID }, ["run_id", "stage_id"]),
    async (args) => {
      const { path } = pathArguments(args, { run_id: "uuid", stage_id: "stage" });
      return getStageResult(deps, user, path["run_id"] ?? "", path["stage_id"] ?? "");
    },
  );
  tool(
    "get_step",
    "One step with its instruction content (PLAN and REPLAN steps; null for DECLARED), its newest 200 attempts and their total (GET /runs/{run_id}/steps/{step_id}).",
    objectSchema({ run_id: UUID, step_id: STEP_KEY }, ["run_id", "step_id"]),
    async (args) => {
      const { path } = pathArguments(args, { run_id: "uuid", step_id: "step" });
      return getStep(deps, user, path["run_id"] ?? "", path["step_id"] ?? "");
    },
  );
  tool(
    "get_attempt",
    "One attempt of the caller's task (never by worker) with its result_md (GET /attempts/{attempt_id}).",
    objectSchema({ attempt_id: UUID }, ["attempt_id"]),
    async (args) => getAttempt(deps, user, pathArguments(args, { attempt_id: "attempt" }).path["attempt_id"] ?? ""),
  );
  tool(
    "get_workflow_version",
    "A cached workflow version: slug, version, hash, description and index as stored; any authenticated user may read it (GET /workflows/{slug}/versions/{version}).",
    objectSchema({ slug: SLUG, version: VERSION }, ["slug", "version"]),
    async (args) => {
      const { path } = pathArguments(args, { slug: "slug", version: "version" });
      return getWorkflowVersion(deps, user, path["slug"] ?? "", path["version"] ?? "");
    },
  );
}
