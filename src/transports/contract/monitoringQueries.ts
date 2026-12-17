// Query decoders of the API 3.4 monitoring reads, shared by REST (URL search parameters) and MCP (tool arguments):
// one schema, then typed values (protocol §14).
import type { QuestionListQuery, RunSearchQuery } from "../../domain/monitoring.ts";
import { invalidRequest } from "../../domain/errors.ts";
import { RUN_STATUSES, type RunStatus } from "../../domain/vocabulary.ts";
import { asBoolean, asInteger, asNullableString, type UnknownRecord } from "../../lib/decode.ts";
import { CONTRACT_SCHEMA_ID } from "./schemas.generated.ts";
import { validateSchema } from "./validate.ts";

const ref = (name: string): { $ref: string } => ({ $ref: `${CONTRACT_SCHEMA_ID}#/$defs/${name}` });
const LIMIT = { type: "integer", minimum: 1, maximum: 100 } as const;
const CURSOR = { type: "string", minLength: 1, maxLength: 200 } as const;
const DATE_TIME = { type: "string", format: "date-time" } as const;

const RUN_SEARCH_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: {
    status: { type: "string", pattern: "^[A-Z_]+(,[A-Z_]+)*$", maxLength: 200 },
    workflow: ref("Slug"),
    workflow_version: ref("WorkflowVersion"),
    started_after: DATE_TIME,
    started_before: DATE_TIME,
    latest_only: { type: "boolean" },
    status_changed_after: DATE_TIME,
    limit: LIMIT,
    cursor: CURSOR,
  },
} as const;

const QUESTION_LIST_QUERY = {
  type: "object",
  additionalProperties: false,
  properties: { run_id: ref("Uuid"), limit: LIMIT, cursor: CURSOR },
} as const;

function runStatuses(text: string): RunStatus[] {
  const statuses: RunStatus[] = [];
  for (const entry of text.split(",")) {
    const status = RUN_STATUSES.find((candidate) => candidate === entry);
    if (status === undefined) throw invalidRequest(`status: ${entry} is not a run status`);
    if (!statuses.includes(status)) statuses.push(status);
  }
  return statuses;
}

function limitOf(input: UnknownRecord): number {
  return input["limit"] === undefined ? 50 : asInteger(input["limit"], "limit");
}

/** Validates the decoded searchRuns inputs (MCP arguments, or REST parameters after `runSearchParams`). */
export function decodeRunSearchQuery(input: UnknownRecord): RunSearchQuery {
  validateSchema("query_searchRuns", RUN_SEARCH_QUERY, input, "query");
  const status = asNullableString(input["status"], "status");
  return {
    statuses: status === null ? null : runStatuses(status),
    workflow: asNullableString(input["workflow"], "workflow"),
    workflowVersion: asNullableString(input["workflow_version"], "workflow_version"),
    startedAfter: asNullableString(input["started_after"], "started_after"),
    startedBefore: asNullableString(input["started_before"], "started_before"),
    latestOnly: input["latest_only"] === undefined ? false : asBoolean(input["latest_only"], "latest_only"),
    statusChangedAfter: asNullableString(input["status_changed_after"], "status_changed_after"),
    limit: limitOf(input),
    cursor: asNullableString(input["cursor"], "cursor"),
  };
}

/** Validates the decoded listQuestions inputs other than the task id. */
export function decodeQuestionListQuery(input: UnknownRecord): QuestionListQuery {
  validateSchema("query_listQuestions", QUESTION_LIST_QUERY, input, "query");
  const runId = asNullableString(input["run_id"], "run_id");
  return { runId: runId === null ? null : runId.toLowerCase(), limit: limitOf(input), cursor: asNullableString(input["cursor"], "cursor") };
}

function booleanParam(text: string, name: string): boolean {
  if (text === "true") return true;
  if (text === "false") return false;
  throw invalidRequest(`${name} must be true or false`);
}

/** Copies the named string parameters, `limit` as an integer and the named booleans; unknown parameters are ignored. */
function params(search: URLSearchParams, strings: readonly string[], booleans: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const name of strings) {
    const value = search.get(name);
    if (value !== null) out[name] = value;
  }
  for (const name of booleans) {
    const value = search.get(name);
    if (value !== null) out[name] = booleanParam(value, name);
  }
  const limit = search.get("limit");
  if (limit !== null) {
    if (!/^[0-9]{1,3}$/.test(limit)) throw invalidRequest("limit must be an integer from 1 to 100");
    out["limit"] = Number(limit);
  }
  return out;
}

/** REST `GET /runs`: URL parameters to the inputs `decodeRunSearchQuery` validates. */
export function runSearchParams(search: URLSearchParams): Record<string, unknown> {
  const strings = ["status", "workflow", "workflow_version", "started_after", "started_before", "status_changed_after", "cursor"];
  return params(search, strings, ["latest_only"]);
}

/** REST `GET /tasks/{task_id}/questions`: URL parameters to the inputs `decodeQuestionListQuery` validates. */
export function questionListParams(search: URLSearchParams): Record<string, unknown> {
  return params(search, ["run_id", "cursor"], []);
}
