// REST routes under /api/v1 (docs/openapi.yaml). Each route authenticates, decodes and calls one handler.
import { API_VERSION } from "../../domain/contract.ts";
import { invalidRequest, notFound } from "../../domain/errors.ts";
import { answerQuestions } from "../../handlers/answers.ts";
import { authenticateUser, authenticateWorker } from "../../handlers/auth.ts";
import type { HandlerDeps, UserCaller, WorkerCaller } from "../../handlers/context.ts";
import { claimWork } from "../../handlers/engine/claim.ts";
import { completeAttempt } from "../../handlers/engine/complete.ts";
import { heartbeat } from "../../handlers/engine/heartbeat.ts";
import { readInput } from "../../handlers/engine/inputs.ts";
import { releaseAttempt } from "../../handlers/engine/release.ts";
import { runStatuses } from "../../handlers/engine/runStatuses.ts";
import { cancelTask, getRun, getRunResult, listRuns, releaseRun, startTask } from "../../handlers/runs.ts";
import { getSettings, putSettings } from "../../handlers/settings.ts";
import { listQuestions, listWorkers, searchRuns } from "../../handlers/monitoringReads.ts";
import { getAttempt, getRunTimeline, getStageResult, getStep, getWorkflowVersion } from "../../handlers/readStubs.ts";
import { createTask, getBreakdownGuide, getTask, listTasks, listWorkflows, updateTaskFields } from "../../handlers/tasks.ts";
import {
  decodeAnswers,
  decodeClaim,
  decodeCompletion,
  decodeRunStatuses,
  decodeSettingsUpdate,
  decodeTaskCreate,
  decodeTaskUpdate,
  decodeUserRelease,
  decodeWorkerRelease,
} from "../contract/requests.ts";
import { decodeQuestionListQuery, decodeRunSearchQuery, questionListParams, runSearchParams } from "../contract/monitoringQueries.ts";
import { decodeTaskListQuery, taskListParams } from "../contract/queries.ts";
import { matchesContract, validateContract } from "../contract/validate.ts";
import { json } from "../contract/responses.ts";
import { markdown, noContent, readJsonBody, readOptionalJsonBody } from "./http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `components.parameters.StageId` of the contract. */
const STAGE_ID = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * How a path capture is validated (protocol §14). `uuid`: a task, run or attempt id; malformed answers 404 (it names
 * nothing), 400 under /attempts/. `stage` and `step`: malformed answers 404. `slug` and `version`: malformed answers 400.
 */
type ParamKind = "uuid" | "stage" | "step" | "slug" | "version";

interface Ctx {
  deps: HandlerDeps;
  request: Request;
  url: URL;
  /** The first path capture. */
  id: string;
  /** Every path capture, validated, in order. */
  params: readonly string[];
}

type UserHandler = (ctx: Ctx, user: UserCaller) => Promise<Response>;
type WorkerHandler = (ctx: Ctx, worker: WorkerCaller) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  /** Kind of each capture; every capture is a `uuid` when absent. */
  params?: readonly ParamKind[];
  run: (ctx: Ctx) => Promise<Response>;
}

function user(handler: UserHandler): (ctx: Ctx) => Promise<Response> {
  return async (ctx) => handler(ctx, await authenticateUser(ctx.deps, ctx.request.headers.get("authorization")));
}

function worker(handler: WorkerHandler): (ctx: Ctx) => Promise<Response> {
  return async (ctx) => handler(ctx, await authenticateWorker(ctx.deps, ctx.request.headers.get("authorization"), ctx.request.headers.get("x-worker-version")));
}

function idempotencyKey(request: Request, required: boolean): string | null {
  const key = request.headers.get("idempotency-key");
  if (key === null) {
    if (required) throw invalidRequest("the Idempotency-Key header is required");
    return null;
  }
  if (key.length < 1 || key.length > 128) throw invalidRequest("Idempotency-Key must have 1 to 128 characters");
  return key;
}

const ROUTES: Route[] = [
  {
    method: "GET",
    pattern: /^\/meta$/,
    run: async ({ deps }) => json(200, { api_version: API_VERSION, server_commit: deps.serverCommit, workflows_url: deps.workflowsUrl }),
  },
  { method: "GET", pattern: /^\/workflows$/, run: user(async ({ deps }) => json(200, await listWorkflows(deps))) },
  { method: "GET", pattern: /^\/breakdown-guide$/, run: user(async () => json(200, getBreakdownGuide())) },
  {
    method: "POST",
    pattern: /^\/tasks$/,
    run: user(async ({ deps, request }, caller) => {
      const key = idempotencyKey(request, false);
      const result = await createTask(deps, caller, decodeTaskCreate(await readJsonBody(request)), key);
      return json(result.status, result.body);
    }),
  },
  {
    method: "GET",
    pattern: /^\/tasks$/,
    run: user(async ({ deps, url }, caller) => json(200, await listTasks(deps, caller, decodeTaskListQuery(taskListParams(url.searchParams))))),
  },
  { method: "GET", pattern: /^\/tasks\/([^/]+)$/, run: user(async ({ deps, id }, caller) => json(200, await getTask(deps, caller, id))) },
  {
    method: "PATCH",
    pattern: /^\/tasks\/([^/]+)$/,
    run: user(async ({ deps, request, id }, caller) => json(200, await updateTaskFields(deps, caller, id, decodeTaskUpdate(await readJsonBody(request))))),
  },
  { method: "POST", pattern: /^\/tasks\/([^/]+)\/start$/, run: user(async ({ deps, id }, caller) => json(201, await startTask(deps, caller, id))) },
  { method: "POST", pattern: /^\/tasks\/([^/]+)\/cancel$/, run: user(async ({ deps, id }, caller) => json(200, await cancelTask(deps, caller, id))) },
  {
    method: "POST",
    pattern: /^\/tasks\/([^/]+)\/answers$/,
    run: user(async ({ deps, request, id }, caller) => {
      const key = idempotencyKey(request, true) ?? "";
      const result = await answerQuestions(deps, caller, id, decodeAnswers(await readJsonBody(request)), key);
      return json(result.status, result.body);
    }),
  },
  { method: "GET", pattern: /^\/tasks\/([^/]+)\/runs$/, run: user(async ({ deps, id }, caller) => json(200, await listRuns(deps, caller, id))) },
  { method: "GET", pattern: /^\/runs\/([^/]+)$/, run: user(async ({ deps, id }, caller) => json(200, await getRun(deps, caller, id))) },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/result$/, run: user(async ({ deps, id }, caller) => json(200, await getRunResult(deps, caller, id))) },
  {
    method: "POST",
    pattern: /^\/runs\/([^/]+)\/release$/,
    run: user(async ({ deps, request, id }, caller) => json(200, await releaseRun(deps, caller, id, decodeUserRelease(await readOptionalJsonBody(request))))),
  },
  // API 3.4 reads (protocol §14): 501 NOT_IMPLEMENTED after authentication, path validation and ownership.
  {
    method: "GET",
    pattern: /^\/runs$/,
    run: user(async ({ deps, url }, caller) => json(200, await searchRuns(deps, caller, decodeRunSearchQuery(runSearchParams(url.searchParams))))),
  },
  { method: "GET", pattern: /^\/runs\/([^/]+)\/timeline$/, run: user(async ({ deps, id }, caller) => json(200, await getRunTimeline(deps, caller, id))) },
  {
    method: "GET",
    pattern: /^\/runs\/([^/]+)\/stages\/([^/]+)\/result$/,
    params: ["uuid", "stage"],
    run: user(async ({ deps, params }, caller) => json(200, await getStageResult(deps, caller, params[0] ?? "", params[1] ?? ""))),
  },
  {
    method: "GET",
    pattern: /^\/runs\/([^/]+)\/steps\/([^/]+)$/,
    params: ["uuid", "step"],
    run: user(async ({ deps, params }, caller) => json(200, await getStep(deps, caller, params[0] ?? "", params[1] ?? ""))),
  },
  { method: "GET", pattern: /^\/attempts\/([^/]+)$/, run: user(async ({ deps, id }, caller) => json(200, await getAttempt(deps, caller, id))) },
  {
    method: "GET",
    pattern: /^\/tasks\/([^/]+)\/questions$/,
    run: user(async ({ deps, id, url }, caller) =>
      json(200, await listQuestions(deps, caller, id, decodeQuestionListQuery(questionListParams(url.searchParams)))),
    ),
  },
  { method: "GET", pattern: /^\/workers$/, run: user(async ({ deps }, caller) => json(200, await listWorkers(deps, caller))) },
  {
    method: "GET",
    pattern: /^\/workflows\/([^/]+)\/versions\/([^/]+)$/,
    params: ["slug", "version"],
    run: user(async ({ deps, params }, caller) => json(200, await getWorkflowVersion(deps, caller, params[0] ?? "", params[1] ?? ""))),
  },
  { method: "GET", pattern: /^\/settings$/, run: user(async ({ deps }, caller) => json(200, await getSettings(deps, caller))) },
  {
    method: "PUT",
    pattern: /^\/settings$/,
    run: user(async ({ deps, request }, caller) => json(200, await putSettings(deps, caller, decodeSettingsUpdate(await readJsonBody(request))))),
  },
  {
    method: "POST",
    pattern: /^\/claims$/,
    run: worker(async ({ deps, request }, caller) => {
      const claim = await claimWork(deps, caller, decodeClaim(await readJsonBody(request)));
      return claim === null ? noContent() : json(200, claim);
    }),
  },
  {
    method: "POST",
    pattern: /^\/run-statuses$/,
    run: worker(async ({ deps, request }, caller) => json(200, await runStatuses(deps, caller, decodeRunStatuses(await readJsonBody(request))))),
  },
  {
    method: "GET",
    pattern: /^\/attempts\/([^/]+)\/inputs$/,
    run: worker(async ({ deps, url, id }, caller) => {
      const ref = url.searchParams.get("ref");
      validateContract("InputRef", ref, "ref");
      return markdown(await readInput(deps, caller, id, ref ?? ""));
    }),
  },
  { method: "POST", pattern: /^\/attempts\/([^/]+)\/heartbeat$/, run: worker(async ({ deps, id }, caller) => json(200, await heartbeat(deps, caller, id))) },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/release$/,
    run: worker(async ({ deps, request, id }, caller) => json(200, await releaseAttempt(deps, caller, id, decodeWorkerRelease(await readJsonBody(request))))),
  },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/complete$/,
    run: worker(async ({ deps, request, id }, caller) => json(200, await completeAttempt(deps, caller, id, decodeCompletion(await readJsonBody(request))))),
  },
];

/** Validates one path capture by kind (see ParamKind); returns it normalized. */
function checkParam(kind: ParamKind, value: string, path: string): string {
  switch (kind) {
    case "uuid":
      if (UUID.test(value)) return value.toLowerCase();
      // Attempt paths answer 400 for a malformed id, as worker operations do; elsewhere such an id names nothing.
      if (path.startsWith("/attempts/")) throw invalidRequest("the attempt id must be a UUID");
      throw notFound("resource");
    case "stage":
      if (STAGE_ID.test(value)) return value;
      throw notFound("stage");
    case "step":
      if (matchesContract("StepKey", value)) return value;
      throw notFound("step");
    case "slug":
      validateContract("Slug", value, "slug");
      return value;
    case "version":
      validateContract("WorkflowVersion", value, "version");
      return value;
  }
  throw new Error(`unknown path parameter kind ${String(kind)}`);
}

/** Dispatches a request whose path is relative to /api/v1. `beforeDb` runs before every route except /meta. */
export async function routeRest(deps: HandlerDeps, request: Request, path: string, beforeDb: () => Promise<void>): Promise<Response> {
  for (const route of ROUTES) {
    const match = route.pattern.exec(path);
    if (match === null || route.method !== request.method) continue;
    const params = match.slice(1).map((value, index) => checkParam(route.params?.[index] ?? "uuid", value ?? "", path));
    if (path !== "/meta") await beforeDb();
    return route.run({ deps, request, url: new URL(request.url), id: params[0] ?? "", params });
  }
  throw notFound("route");
}
