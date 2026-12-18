// Query decoders shared by REST (URL search parameters) and MCP (tool arguments): one schema, then typed values.
import type { TaskListQuery } from "../../domain/requests.ts";
import { invalidRequest } from "../../domain/errors.ts";
import { asBoolean, asInteger, asStringArray, asNullableString, type UnknownRecord } from "../../lib/decode.ts";
import { CONTRACT_SCHEMA_ID } from "./schemas.generated.ts";
import { validateSchema } from "./validate.ts";

const UUID_REF = { $ref: `${CONTRACT_SCHEMA_ID}#/$defs/Uuid` } as const;

/** Decoded `listTasks` query; `task_ids` is an array here (REST splits its comma-separated value). */
const TASK_LIST_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string" },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    cursor: { type: "string" },
    task_ids: { type: "array", minItems: 1, maxItems: 32, items: UUID_REF },
    depends_on: UUID_REF,
    updated_after: { type: "string", format: "date-time" },
    include_question_bodies: { type: "boolean" },
  },
} as const;

/** Validates the decoded listTasks inputs (MCP arguments, or REST parameters after `taskListParams`). */
export function decodeTaskListQuery(input: UnknownRecord): TaskListQuery {
  validateSchema("query_listTasks", TASK_LIST_QUERY, input, "query");
  return {
    status: asNullableString(input["status"], "status"),
    limit: input["limit"] === undefined ? 50 : asInteger(input["limit"], "limit"),
    cursor: asNullableString(input["cursor"], "cursor"),
    taskIds: input["task_ids"] === undefined ? null : asStringArray(input["task_ids"], "task_ids").map((id) => id.toLowerCase()),
    dependsOn: asNullableString(input["depends_on"], "depends_on"),
    updatedAfter: asNullableString(input["updated_after"], "updated_after"),
    includeQuestionBodies: input["include_question_bodies"] === undefined ? true : asBoolean(input["include_question_bodies"], "include_question_bodies"),
  };
}

function booleanParam(text: string, name: string): boolean {
  if (text === "true") return true;
  if (text === "false") return false;
  throw invalidRequest(`${name} must be true or false`);
}

/** REST `GET /tasks`: URL parameters to the inputs `decodeTaskListQuery` validates. Unknown parameters are ignored. */
export function taskListParams(params: URLSearchParams): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of ["status", "cursor", "depends_on", "updated_after"]) {
    const value = params.get(name);
    if (value !== null) out[name] = value;
  }
  const limit = params.get("limit");
  if (limit !== null) {
    if (!/^[0-9]{1,3}$/.test(limit)) throw invalidRequest("limit must be an integer from 1 to 100");
    out["limit"] = Number(limit);
  }
  const taskIds = params.get("task_ids");
  if (taskIds !== null) out["task_ids"] = taskIds.split(",");
  const bodies = params.get("include_question_bodies");
  if (bodies !== null) out["include_question_bodies"] = booleanParam(bodies, "include_question_bodies");
  return out;
}
