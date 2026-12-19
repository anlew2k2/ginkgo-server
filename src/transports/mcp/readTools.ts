// MCP tools of the API 3.4 reads (docs/mcp.md): same names and constraints as REST, same handlers.
import type { JsonSchemaType } from "@modelcontextprotocol/server";
import type { HandlerDeps, UserCaller } from "../../handlers/context.ts";
import { listQuestions, listWorkers, searchRuns } from "../../handlers/monitoringReads.ts";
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
}
