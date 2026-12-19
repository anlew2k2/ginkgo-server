// MCP tools (docs/mcp.md): each maps one user operation and calls the same handler as REST.
import { fromJsonSchema, McpServer, type CallToolResult, type JsonSchemaType, type StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { invalidRequest } from "../../domain/errors.ts";
import { asRecord, asString, type UnknownRecord } from "../../lib/decode.ts";
import { answerQuestions } from "../../handlers/answers.ts";
import type { HandlerDeps, UserCaller } from "../../handlers/context.ts";
import { cancelTask, getRun, getRunResult, listRuns, releaseRun, startTask } from "../../handlers/runs.ts";
import { resumeRun } from "../../handlers/resume.ts";
import { getSettings, putSettings } from "../../handlers/settings.ts";
import { createTask, getBreakdownGuide, getTask, listTasks, listWorkflows, updateTaskFields } from "../../handlers/tasks.ts";
import { decodeAnswers, decodeResume, decodeSettingsUpdate, decodeTaskCreate, decodeTaskUpdate, decodeUserRelease } from "../contract/requests.ts";
import { decodeTaskListQuery } from "../contract/queries.ts";
import { CONTRACT_SCHEMA } from "../contract/schemas.generated.ts";
import { toApiError } from "../contract/responses.ts";
import { validateSchema } from "../contract/validate.ts";
import { advertisedSchema } from "./advertisedSchema.ts";
import { registerDrilldownTools } from "./drilldownTools.ts";
import { registerReadTools } from "./readTools.ts";

const UUID_SCHEMA = { type: "string", format: "uuid" } as const;
const SLUG_SCHEMA = { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" } as const;
const PRIORITY_SCHEMA = { type: "string", enum: ["high", "medium", "low"] } as const;
const KEY_SCHEMA = { type: "string", minLength: 1, maxLength: 128 } as const;

function objectSchema(properties: Record<string, JsonSchemaType>, required: readonly string[]): JsonSchemaType {
  return { type: "object", additionalProperties: false, properties, required: [...required] };
}

function success(body: unknown): CallToolResult {
  const structured = asRecord(body, "tool result");
  return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: { ...structured } };
}

function failure(error: unknown): CallToolResult {
  const body = { error: toApiError(error).toBody() };
  return { content: [{ type: "text", text: JSON.stringify(body) }], isError: true };
}

async function call(work: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return success(await work());
  } catch (error) {
    return failure(error);
  }
}

function without(record: UnknownRecord, ...keys: string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !keys.includes(key)));
}

function optionalString(record: UnknownRecord, key: string): string | null {
  return record[key] === undefined ? null : asString(record[key], key);
}

/**
 * The advertised schema with an SDK-side check that accepts every value. The SDK otherwise rejects a schema failure
 * with a plain-text error before the tool runs; tools registered with `validatesArguments` check their arguments
 * against the same schema themselves and answer the structured INVALID_REQUEST of their REST operation.
 */
function selfValidated(schema: JsonSchemaType): StandardSchemaWithJSON {
  return {
    "~standard": {
      version: 1,
      vendor: "ginkgo",
      jsonSchema: { input: () => schema, output: () => schema },
      validate: (value: unknown) => ({ value }),
    },
  };
}

const WORKFLOW_HINT = "`workflow` is required: a slug from list_workflows.";

/** Builds a fresh stateless MCP server for one request of an authenticated user (S3). */
export function buildMcpServer(deps: HandlerDeps, user: UserCaller): McpServer {
  const server = new McpServer({ name: "ginkgo", version: "1.0.0" });
  const settingsSchema = CONTRACT_SCHEMA.$defs.SettingsUpdate;
  const tool = (
    name: string,
    description: string,
    schema: JsonSchemaType,
    run: (args: UnknownRecord) => Promise<unknown>,
    options?: { validatesArguments: boolean },
  ): void => {
    const validatesArguments = options?.validatesArguments === true;
    const inputSchema = validatesArguments ? selfValidated(schema) : fromJsonSchema(schema);
    server.registerTool(name, { description, inputSchema }, async (args: unknown) =>
      call(async () => {
        // The advertised schema, checked here so a failure is the structured INVALID_REQUEST of the REST operation.
        if (validatesArguments) validateSchema(`mcp_${name}`, schema, args ?? {}, "arguments");
        return run(asRecord(args ?? {}, "arguments"));
      }),
    );
  };
  const empty = objectSchema({}, []);

  tool("list_workflows", "List the workflows a task can use (GET /workflows). The slugs are the valid `workflow` values of create_task.", empty, async () =>
    listWorkflows(deps),
  );
  tool(
    "get_breakdown_guide",
    "Read before creating large tasks (GET /breakdown-guide). Returns S/M/L/XL sizing rules and how to split into a depends_on DAG. The server never splits tasks itself.",
    empty,
    async () => getBreakdownGuide(),
  );
  const dependsOnSchema = { anyOf: [{ type: "array", maxItems: 32, items: UUID_SCHEMA }, { type: "null" }] } as const;
  const sizeSchema = { anyOf: [{ type: "string", enum: ["S", "M", "L", "XL"] }, { type: "null" }] } as const;
  tool(
    "create_task",
    `Create a task (POST /tasks). ${WORKFLOW_HINT} Optional depends_on (task ids that must DONE first) and size (S/M/L/XL label). Call get_breakdown_guide before splitting large briefs.`,
    objectSchema(
      {
        content: { type: "string", minLength: 1 },
        workflow: SLUG_SCHEMA,
        priority: PRIORITY_SCHEMA,
        depends_on: dependsOnSchema,
        size: sizeSchema,
        idempotency_key: KEY_SCHEMA,
      },
      ["content", "workflow"],
    ),
    async (args) => (await createTask(deps, user, decodeTaskCreate(without(args, "idempotency_key")), optionalString(args, "idempotency_key"))).body,
  );
  tool(
    "list_tasks",
    "List the caller's tasks, newest first (GET /tasks). Optional filters: task_ids (1 to 32; unknown or foreign ids are omitted), depends_on (dependents of a task), updated_after (RFC 3339), include_question_bodies (default true).",
    objectSchema(
      {
        status: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string" },
        task_ids: { type: "array", minItems: 1, maxItems: 32, items: UUID_SCHEMA },
        depends_on: UUID_SCHEMA,
        updated_after: { type: "string", format: "date-time" },
        include_question_bodies: { type: "boolean" },
      },
      [],
    ),
    async (args) => listTasks(deps, user, decodeTaskListQuery(args)),
  );
  tool(
    "get_task",
    "Get a task with its status, reason and open questions (GET /tasks/{task_id}).",
    objectSchema({ task_id: UUID_SCHEMA }, ["task_id"]),
    async (args) => getTask(deps, user, asString(args["task_id"], "task_id")),
  );
  tool(
    "update_task",
    "Edit content, priority, depends_on or size while no run is active; change workflow only before the first run (PATCH /tasks/{task_id}).",
    objectSchema(
      {
        task_id: UUID_SCHEMA,
        content: { type: "string", minLength: 1 },
        priority: PRIORITY_SCHEMA,
        workflow: SLUG_SCHEMA,
        depends_on: dependsOnSchema,
        size: sizeSchema,
      },
      ["task_id"],
    ),
    async (args) => updateTaskFields(deps, user, asString(args["task_id"], "task_id"), decodeTaskUpdate(without(args, "task_id"))),
  );
  tool(
    "start_task",
    "Start a new run (POST /tasks/{task_id}/start). If depends_on are not DONE yet, the run is WAITING_FOR_DEPS until they finish.",
    objectSchema({ task_id: UUID_SCHEMA }, ["task_id"]),
    async (args) => startTask(deps, user, asString(args["task_id"], "task_id")),
  );
  tool("cancel_task", "Cancel the task's active run (POST /tasks/{task_id}/cancel).", objectSchema({ task_id: UUID_SCHEMA }, ["task_id"]), async (args) =>
    cancelTask(deps, user, asString(args["task_id"], "task_id")),
  );
  tool(
    "answer_questions",
    "Answer open questions of the task's active run (POST /tasks/{task_id}/answers). idempotency_key replaces the Idempotency-Key header.",
    objectSchema(
      {
        task_id: UUID_SCHEMA,
        answers: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: objectSchema({ question: { type: "integer", minimum: 1 }, text: { type: "string", minLength: 1 } }, ["question", "text"]),
        },
        idempotency_key: KEY_SCHEMA,
      },
      ["task_id", "answers", "idempotency_key"],
    ),
    async (args) => {
      const key = optionalString(args, "idempotency_key");
      if (key === null) throw invalidRequest("idempotency_key is required");
      const answers = decodeAnswers({ answers: args["answers"] });
      return (await answerQuestions(deps, user, asString(args["task_id"], "task_id"), answers, key)).body;
    },
  );
  tool("list_runs", "List the runs of a task, newest first (GET /tasks/{task_id}/runs).", objectSchema({ task_id: UUID_SCHEMA }, ["task_id"]), async (args) =>
    listRuns(deps, user, asString(args["task_id"], "task_id")),
  );
  tool(
    "get_run",
    "Get a run with the worker holding it, its stages, steps and attempts (GET /runs/{run_id}).",
    objectSchema({ run_id: UUID_SCHEMA }, ["run_id"]),
    async (args) => getRun(deps, user, asString(args["run_id"], "run_id")),
  );
  tool(
    "get_run_result",
    "Get result.md of the run's last closed stage (GET /runs/{run_id}/result).",
    objectSchema({ run_id: UUID_SCHEMA }, ["run_id"]),
    async (args) => getRunResult(deps, user, asString(args["run_id"], "run_id")),
  );
  tool(
    "release_run",
    "Return a run to the worker pool, e.g. when the worker holding it is gone; its running attempt is cancelled without counting (POST /runs/{run_id}/release).",
    objectSchema({ run_id: UUID_SCHEMA, reason: { type: "string", minLength: 1, maxLength: 2000 } }, ["run_id"]),
    async (args) => releaseRun(deps, user, asString(args["run_id"], "run_id"), decodeUserRelease(without(args, "run_id"))),
  );
  tool(
    "resume_run",
    "Resume the task's newest FAILED or CANCELLED run as a new run on the same workflow version: stages that closed are carried over and the run continues at the first stage that did not close, or at an earlier from_stage (POST /runs/{run_id}/resume).",
    objectSchema({ run_id: UUID_SCHEMA, from_stage: { type: "string", pattern: "^[a-z][a-z0-9-]{0,31}$" } }, ["run_id"]),
    async (args) => resumeRun(deps, user, asString(args["run_id"], "run_id"), decodeResume(without(args, "run_id"))),
  );
  registerReadTools(tool, deps, user);
  // The drill-down tools check their own arguments with the REST rules, so they answer REST Error bodies.
  const toolCheckingItsArguments = (name: string, description: string, schema: JsonSchemaType, run: (args: UnknownRecord) => Promise<unknown>): void => {
    server.registerTool(name, { description, inputSchema: advertisedSchema(schema) }, async (args: unknown) =>
      call(async () => run(asRecord(args ?? {}, "arguments"))),
    );
  };
  registerDrilldownTools(toolCheckingItsArguments, deps, user);
  tool("get_settings", "Get the caller's shared settings (GET /settings).", empty, async () => getSettings(deps, user));
  tool(
    "update_settings",
    "Replace the shared settings; version must equal the stored version (PUT /settings).",
    objectSchema(settingsSchema.properties, settingsSchema.required),
    async (args) => putSettings(deps, user, decodeSettingsUpdate(args)),
  );
  return server;
}
