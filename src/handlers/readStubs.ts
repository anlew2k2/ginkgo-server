// API 3.4 read operations whose handlers the monitoring-reads task builds (protocol §14). Until then each one
// authenticates (transport), validates its path (router) and resolves ownership of its task with A19, so a foreign
// id answers 404, and then answers 501 NOT_IMPLEMENTED.
import { ApiError } from "../domain/errors.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { authorizeTask } from "./readAccess.ts";

function notImplemented(operation: string): ApiError {
  return new ApiError("NOT_IMPLEMENTED", `${operation} is not implemented yet`);
}

/** GET /runs */
export async function searchRuns(_deps: HandlerDeps, _user: UserCaller): Promise<never> {
  throw notImplemented("searchRuns");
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
