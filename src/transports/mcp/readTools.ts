// MCP tools of the API 3.4 reads (docs/mcp.md): same names and constraints as REST, same handlers.
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { HandlerDeps, UserCaller } from "../../handlers/context.ts";
import { listQuestions, listWorkers, searchRuns } from "../../handlers/monitoringReads.ts";
import { getAttempt, getRunTimeline, getStageResult, getStep, getWorkflowVersion } from "../../handlers/readStubs.ts";
import { decodeQuestionListQuery, decodeRunSearchQuery } from "../contract/monitoringQueries.ts";
import { asString, type UnknownRecord } from "../../lib/decode.ts";

/** `validatesArguments`: the tool checks its arguments against its schema itself and answers INVALID_REQUEST. */
export type ToolRegistrar = (
  name: string,
  description: string,
  schema: JsonSchemaType,
  run: (args: UnknownRecord) => Promise<unknown>,
  options?: { validatesArguments: boolean },
) => void;

/** The monitoring tools answer malformed arguments as their REST operations do: a structured INVALID_REQUEST. */
const VALIDATES_ARGUMENTS = { validatesArguments: true } as const;

const UUID = { type: "string", format: "uuid" } as const;
const SLUG = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" } as const;
const VERSION = { type: "string", pattern: "^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$" } as const;
const STEP_KEY = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}\\.[a-z][a-z0-9.-]{0,127}$" } as const;
const DATE_TIME = { type: "string", format: "date-time" } as const;
const CURSOR = { type: "string", maxLength: 200 } as const;

function objectSchema(properties: Record<string, JsonSchemaType>, required: readonly string[]): JsonSchemaType {
  return { type: "object", additionalProperties: false, properties, required: [...required] };
}

/** Registers the eight API 3.4 read tools for one caller. */
export function registerReadTools(tool: ToolRegistrar, deps: HandlerDeps, user: UserCaller): void {
  tool(
    "search_runs",
    "The caller's runs across tasks, newest first, with what a board needs: task title and priority, status since, open questions, worker (GET /runs). status: one or several run statuses, comma-separated.",
    objectSchema(
      {
        status: { type: "string" },
        workflow: SLUG,
        workflow_version: VERSION,
        started_after: DATE_TIME,
        started_before: DATE_TIME,
        latest_only: { type: "boolean" },
        status_changed_after: DATE_TIME,
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: CURSOR,
      },
      [],
    ),
    async (args) => searchRuns(deps, user, decodeRunSearchQuery(args)),
    VALIDATES_ARGUMENTS,
  );
  tool(
    "get_run_timeline",
    "Status transitions and events of one run after a cursor t<transition_id>.e<event_id> (GET /runs/{run_id}/timeline).",
    objectSchema(
      {
        run_id: UUID,
        after: { type: "string", pattern: "^t(0|[1-9][0-9]{0,18})\\.e(0|[1-9][0-9]{0,18})$" },
        limit: { type: "integer", minimum: 1, maximum: 2000 },
      },
      ["run_id"],
    ),
    async (args) => getRunTimeline(deps, user, asString(args["run_id"], "run_id")),
  );
  tool(
    "get_stage_result",
    "Stored result of one stage, with its result_kind (GET /runs/{run_id}/stages/{stage_id}/result).",
    objectSchema({ run_id: UUID, stage_id: SLUG }, ["run_id", "stage_id"]),
    async (args) => getStageResult(deps, user, asString(args["run_id"], "run_id"), asString(args["stage_id"], "stage_id")),
  );
  tool(
    "get_step",
    "One step with its instruction content and newest attempts (GET /runs/{run_id}/steps/{step_id}).",
    objectSchema({ run_id: UUID, step_id: STEP_KEY }, ["run_id", "step_id"]),
    async (args) => getStep(deps, user, asString(args["run_id"], "run_id"), asString(args["step_id"], "step_id")),
  );
  tool(
    "get_attempt",
    "One attempt of the caller's task with its result_md (GET /attempts/{attempt_id}).",
    objectSchema({ attempt_id: UUID }, ["attempt_id"]),
    async (args) => getAttempt(deps, user, asString(args["attempt_id"], "attempt_id")),
  );
  tool(
    "list_questions",
    "Questions of a task, open and closed, by number; optional run_id (GET /tasks/{task_id}/questions).",
    objectSchema({ task_id: UUID, run_id: UUID, limit: { type: "integer", minimum: 1, maximum: 100 }, cursor: CURSOR }, ["task_id"]),
    async ({ task_id: taskId, ...query }) => listQuestions(deps, user, asString(taskId, "task_id"), decodeQuestionListQuery(query)),
    VALIDATES_ARGUMENTS,
  );
  tool(
    "list_workers",
    "The caller's workers with the runs and attempts they hold for the caller (GET /workers).",
    objectSchema({}, []),
    async () => listWorkers(deps, user),
    VALIDATES_ARGUMENTS,
  );
  tool(
    "get_workflow_version",
    "A cached workflow version: slug, version, hash, description and index (GET /workflows/{slug}/versions/{version}).",
    objectSchema({ slug: SLUG, version: VERSION }, ["slug", "version"]),
    async (args) => getWorkflowVersion(deps, user, asString(args["slug"], "slug"), asString(args["version"], "version")),
  );
}
