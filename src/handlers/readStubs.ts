// API 3.4 read operations whose handlers the monitoring-reads and drill-down-reads tasks build (protocol §14).
// Until then each one authenticates (transport), validates its path (router) and resolves ownership of its task,
// run or attempt with A19, so a foreign id answers 404, and then answers 501 NOT_IMPLEMENTED.
import { ApiError } from "../domain/errors.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { authorizeAttempt, authorizeRun, authorizeTask } from "./readAccess.ts";

function notImplemented(operation: string): ApiError {
  return new ApiError("NOT_IMPLEMENTED", `${operation} is not implemented yet`);
}

/** GET /runs */
export async function searchRuns(_deps: HandlerDeps, _user: UserCaller): Promise<never> {
  throw notImplemented("searchRuns");
}

/** GET /runs/{run_id}/timeline */
export async function getRunTimeline(deps: HandlerDeps, user: UserCaller, runId: string): Promise<never> {
  await authorizeRun(deps, user, runId);
  throw notImplemented("getRunTimeline");
}

/** GET /runs/{run_id}/stages/{stage_id}/result */
export async function getStageResult(deps: HandlerDeps, user: UserCaller, runId: string, _stageId: string): Promise<never> {
  await authorizeRun(deps, user, runId);
  throw notImplemented("getStageResult");
}

/** GET /runs/{run_id}/steps/{step_id} */
export async function getStep(deps: HandlerDeps, user: UserCaller, runId: string, _stepId: string): Promise<never> {
  await authorizeRun(deps, user, runId);
  throw notImplemented("getStep");
}

/** GET /attempts/{attempt_id}: ownership by task, never by worker. */
export async function getAttempt(deps: HandlerDeps, user: UserCaller, attemptId: string): Promise<never> {
  await authorizeAttempt(deps, user, attemptId);
  throw notImplemented("getAttempt");
}

/** GET /tasks/{task_id}/questions */
export async function listQuestions(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<never> {
  await authorizeTask(deps, user, taskId);
  throw notImplemented("listQuestions");
}

/** GET /workers */
export async function listWorkers(_deps: HandlerDeps, _user: UserCaller): Promise<never> {
  throw notImplemented("listWorkers");
}

/** GET /workflows/{slug}/versions/{version}: a cached version is not task data; any authenticated user may read it. */
export async function getWorkflowVersion(_deps: HandlerDeps, _user: UserCaller, _slug: string, _version: string): Promise<never> {
  throw notImplemented("getWorkflowVersion");
}
