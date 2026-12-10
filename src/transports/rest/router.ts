// REST routes under /api/v1 (docs/openapi.yaml). Each route authenticates, decodes and calls one handler.
import { API_VERSION } from "../../domain/contract.ts";
import { invalidRequest, notFound } from "../../domain/errors.ts";
import { answerQuestions } from "../../handlers/answers.ts";
import { authenticateUser, authenticateWorker } from "../../handlers/auth.ts";
import type { HandlerDeps, UserCaller, WorkerCaller } from "../../handlers/context.ts";
import { claimWork } from "../../handlers/engine/claim.ts";
import { completeAttempt } from "../../handlers/engine/complete.ts";
import { heartbeat, recordIntent } from "../../handlers/engine/heartbeat.ts";
import { readInput } from "../../handlers/engine/inputs.ts";
import { adoptMerge, recordConflict, recordMerged, recordPendingMerge } from "../../handlers/engine/merge.ts";
import { cancelTask, getRun, getRunResult, listRuns, startTask } from "../../handlers/runs.ts";
import { getSettings, putSettings } from "../../handlers/settings.ts";
import { createTask, getTask, listTasks, listWorkflows, updateTaskFields } from "../../handlers/tasks.ts";
import {
  decodeAnswers,
  decodeClaim,
  decodeCompletion,
  decodeConflict,
  decodeMergeRef,
  decodePendingMerge,
  decodeSettingsUpdate,
  decodeTaskCreate,
  decodeTaskUpdate,
  decodeWorkspace,
} from "../contract/requests.ts";
import { validateContract } from "../contract/validate.ts";
import { json } from "../contract/responses.ts";
import { markdown, noContent, readJsonBody } from "./http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface Ctx {
  deps: HandlerDeps;
  request: Request;
  url: URL;
  id: string;
}

type UserHandler = (ctx: Ctx, user: UserCaller) => Promise<Response>;
type WorkerHandler = (ctx: Ctx, worker: WorkerCaller) => Promise<Response>;

interface Route {
  method: string;
  pattern: RegExp;
  run: (ctx: Ctx) => Promise<Response>;
}

function user(handler: UserHandler): (ctx: Ctx) => Promise<Response> {
  return async (ctx) => handler(ctx, await authenticateUser(ctx.deps, ctx.request.headers.get("authorization")));
}

function worker(handler: WorkerHandler): (ctx: Ctx) => Promise<Response> {
  return async (ctx) =>
    handler(
      ctx,
      await authenticateWorker(ctx.deps, ctx.request.headers.get("authorization"), ctx.request.headers.get("x-worker-version")),
    );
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

function listQuery(url: URL): { status: string | null; limit: number; cursor: string | null } {
  const limitText = url.searchParams.get("limit");
  const limit = limitText === null ? 50 : Number(limitText);
  if (!/^[0-9]+$/.test(limitText ?? "50") || limit < 1 || limit > 100) throw invalidRequest("limit must be an integer from 1 to 100");
  return { status: url.searchParams.get("status"), limit, cursor: url.searchParams.get("cursor") };
}

const ROUTES: Route[] = [
  {
    method: "GET",
    pattern: /^\/meta$/,
    run: async ({ deps }) => json(200, { api_version: API_VERSION, server_commit: deps.serverCommit, workflows_url: deps.workflowsUrl }),
  },
  { method: "GET", pattern: /^\/workflows$/, run: user(async ({ deps }) => json(200, await listWorkflows(deps))) },
  {
    method: "POST",
    pattern: /^\/tasks$/,
    run: user(async ({ deps, request }, caller) => {
      const key = idempotencyKey(request, false);
      const result = await createTask(deps, caller, decodeTaskCreate(await readJsonBody(request)), key);
      return json(result.status, result.body);
    }),
  },
  { method: "GET", pattern: /^\/tasks$/, run: user(async ({ deps, url }, caller) => json(200, await listTasks(deps, caller, listQuery(url)))) },
  { method: "GET", pattern: /^\/tasks\/([^/]+)$/, run: user(async ({ deps, id }, caller) => json(200, await getTask(deps, caller, id))) },
  {
    method: "PATCH",
    pattern: /^\/tasks\/([^/]+)$/,
    run: user(async ({ deps, request, id }, caller) =>
      json(200, await updateTaskFields(deps, caller, id, decodeTaskUpdate(await readJsonBody(request)))),
    ),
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
    pattern: /^\/attempts\/([^/]+)\/intents$/,
    run: worker(async ({ deps, request, id }, caller) => json(200, await recordIntent(deps, caller, id, decodeWorkspace(await readJsonBody(request))))),
  },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/pending-merge$/,
    run: worker(async ({ deps, request, id }, caller) =>
      json(200, await recordPendingMerge(deps, caller, id, decodePendingMerge(await readJsonBody(request)))),
    ),
  },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/merged$/,
    run: worker(async ({ deps, request, id }, caller) =>
      json(200, await recordMerged(deps, caller, id, decodeMergeRef("request_recordMerged", await readJsonBody(request)))),
    ),
  },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/adopt$/,
    run: worker(async ({ deps, request, id }, caller) =>
      json(200, await adoptMerge(deps, caller, id, decodeMergeRef("request_adoptMerge", await readJsonBody(request)))),
    ),
  },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/conflict$/,
    run: worker(async ({ deps, request, id }, caller) => json(200, await recordConflict(deps, caller, id, decodeConflict(await readJsonBody(request))))),
  },
  {
    method: "POST",
    pattern: /^\/attempts\/([^/]+)\/complete$/,
    run: worker(async ({ deps, request, id }, caller) => json(200, await completeAttempt(deps, caller, id, decodeCompletion(await readJsonBody(request))))),
  },
];

/** Dispatches a request whose path is relative to /api/v1. `beforeDb` runs before every route except /meta. */
export async function routeRest(deps: HandlerDeps, request: Request, path: string, beforeDb: () => Promise<void>): Promise<Response> {
  for (const route of ROUTES) {
    const match = route.pattern.exec(path);
    if (match === null || route.method !== request.method) continue;
    const id = match[1] ?? "";
    // Worker operations answer 400 for a malformed path id; user operations list no 400, and such an id names nothing.
    if (match[1] !== undefined && !UUID.test(id)) {
      if (path.startsWith("/attempts/")) throw invalidRequest("the attempt id must be a UUID");
      throw notFound("resource");
    }
    if (path !== "/meta") await beforeDb();
    return route.run({ deps, request, url: new URL(request.url), id: id.toLowerCase() });
  }
  throw notFound("route");
}
