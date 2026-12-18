// Backlog operations (O9, FD2–FD3): create, list, get, update, workflows, breakdown guide.
import { randomUUID } from "node:crypto";
import { breakdownGuide, type BreakdownGuide } from "../domain/breakdown.ts";
import { ApiError, invalidRequest, invalidState, notFound } from "../domain/errors.ts";
import type { TaskCreateInput, TaskListQuery, TaskUpdateInput } from "../domain/requests.ts";
import { assertAcyclicTaskDeps, normalizeDependsOn } from "../domain/taskDeps.ts";
import { TASK_STATUSES } from "../domain/vocabulary.ts";
import { canonicalJson, sha256Hex } from "../lib/hash.ts";
import type { Db } from "../repositories/db.ts";
import { readAsOf } from "../repositories/revision.ts";
import { findActiveRunOfTask, hasAnyRun } from "../repositories/runs.ts";
import {
  findTasksOfUser,
  insertTask,
  listTaskDepsOfUser,
  listTaskViews,
  lockTask,
  lockUserTaskGraph,
  openQuestionsOfTasks,
  updateTask,
  type TaskView,
} from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { expireLapsed } from "./engine/expiry.ts";
import { idempotent, replayIfKnown, type JsonResult } from "./idempotency.ts";
import { authorizeTask } from "./readAccess.ts";
import { ok, transact } from "./transaction.ts";
import { taskBody, upgradeStoredTask, type TaskBody } from "./views.ts";

export interface WorkflowSummary {
  slug: string;
  description: string;
  current: string;
}

export async function listWorkflows(deps: HandlerDeps): Promise<{ workflows: WorkflowSummary[] }> {
  const entries = await deps.catalog.registry();
  const workflows = await Promise.all(
    entries.map(async (entry) => {
      const version = await deps.catalog.ensureVersion(deps.sql, entry.slug, entry.current);
      return { slug: entry.slug, description: version.description, current: entry.current };
    }),
  );
  return { workflows };
}

export function getBreakdownGuide(): BreakdownGuide {
  return breakdownGuide();
}

async function requireKnownWorkflow(deps: HandlerDeps, slug: string): Promise<void> {
  const entries = await deps.catalog.registry();
  if (entries.some((entry) => entry.slug === slug)) return;
  throw new ApiError("WORKFLOW_UNKNOWN", `unknown workflow ${slug}`, { details: { slugs: entries.map((entry) => entry.slug) } });
}

async function taskBodies(db: Db, views: readonly TaskView[], includeQuestionBodies = true): Promise<TaskBody[]> {
  const questions = await openQuestionsOfTasks(
    db,
    views.map((view) => view.task.task_id),
  );
  return views.map((view) =>
    taskBody(
      view,
      questions.filter((question) => question.task_id === view.task.task_id),
      includeQuestionBodies,
    ),
  );
}

async function loadTask(db: Db, userId: string, taskId: string): Promise<TaskBody> {
  const views = await listTaskViews(db, { userId, taskId, status: null, after: null, limit: 1 });
  const [body] = await taskBodies(db, views);
  if (body === undefined) throw notFound("task");
  return body;
}

/** Validates depends_on ids exist for the user and keep the graph acyclic (FD3). */
async function validatedDependsOn(db: Db, userId: string, taskId: string, raw: string[] | null | undefined): Promise<string[]> {
  const dependsOn = normalizeDependsOn(raw);
  if (dependsOn.length === 0) return [];
  const found = await findTasksOfUser(db, userId, dependsOn);
  if (found.length !== dependsOn.length) {
    const have = new Set(found.map((task) => task.task_id));
    const missing = dependsOn.find((id) => !have.has(id));
    throw invalidRequest(`depends_on task not found: ${missing ?? ""}`);
  }
  const existing = await listTaskDepsOfUser(db, userId);
  assertAcyclicTaskDeps(existing, taskId, dependsOn);
  return dependsOn;
}

export async function createTask(deps: HandlerDeps, user: UserCaller, input: TaskCreateInput, key: string | null): Promise<JsonResult> {
  const ref = key === null ? null : { userId: user.userId, operation: "createTask", key, requestHash: sha256Hex(canonicalJson(input)) };
  const replay = await replayIfKnown(deps, ref);
  if (replay !== null) return { status: replay.status, body: upgradeStoredTask(replay.body) };
  await requireKnownWorkflow(deps, input.workflow);
  const result = await idempotent(deps, "create-task", ref, async (tx) => {
    await lockUserTaskGraph(tx, user.userId);
    const provisionalId = randomUUID();
    const dependsOn = await validatedDependsOn(tx, user.userId, provisionalId, input.depends_on);
    const task = await insertTask(tx, {
      userId: user.userId,
      content: input.content,
      priority: input.priority,
      workflow: input.workflow,
      dependsOn,
      size: input.size,
    });
    return { status: 201, body: await loadTask(tx, user.userId, task.task_id) };
  });
  return { status: result.status, body: upgradeStoredTask(result.body) };
}

export async function getTask(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<TaskBody> {
  await authorizeTask(deps, user, taskId);
  return loadTask(deps.sql, user.userId, taskId);
}

function decodeCursor(cursor: string): { createdUs: string; taskId: string } {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const match = /^([0-9]{1,20}):([0-9a-f-]{36})$/.exec(text);
  if (match === null) throw invalidRequest("cursor is not valid");
  return { createdUs: match[1] ?? "", taskId: match[2] ?? "" };
}

function encodeCursor(view: TaskView): string {
  return Buffer.from(`${view.created_us}:${view.task.task_id}`, "utf8").toString("base64url");
}

export interface TaskListBody {
  tasks: TaskBody[];
  next_cursor: string | null;
  /**
   * Database time taken before the tasks are read. An updateTask not yet committed then can carry an earlier
   * updated_at, so pollers pass updated_after = previous as_of minus an overlap and merge by task_id (protocol §14).
   */
  as_of: string;
}

export async function listTasks(deps: HandlerDeps, user: UserCaller, query: TaskListQuery): Promise<TaskListBody> {
  const status = query.status === null ? null : (TASK_STATUSES.find((candidate) => candidate === query.status) ?? null);
  if (query.status !== null && status === null) throw invalidRequest("status is not a task status");
  await expireLapsed(deps, { userId: user.userId });
  const asOf = await readAsOf(deps.sql);
  const views = await listTaskViews(deps.sql, {
    userId: user.userId,
    taskId: null,
    status,
    after: query.cursor === null ? null : decodeCursor(query.cursor),
    limit: query.limit + 1,
    taskIds: query.taskIds,
    dependsOn: query.dependsOn,
    updatedAfter: query.updatedAfter,
  });
  const page = views.slice(0, query.limit);
  const last = page.at(-1);
  return {
    tasks: await taskBodies(deps.sql, page, query.includeQuestionBodies),
    next_cursor: views.length > query.limit && last !== undefined ? encodeCursor(last) : null,
    as_of: asOf.toISOString(),
  };
}

export async function updateTaskFields(deps: HandlerDeps, user: UserCaller, taskId: string, input: TaskUpdateInput): Promise<TaskBody> {
  if (input.workflow !== undefined) await requireKnownWorkflow(deps, input.workflow);
  return transact(deps, "update-task", async (tx) => {
    await lockUserTaskGraph(tx, user.userId);
    const task = await lockTask(tx, taskId, user.userId);
    if (task === null) throw notFound("task");
    if ((await findActiveRunOfTask(tx, taskId)) !== null) throw invalidState("the task has an active run");
    const workflowChanges = input.workflow !== undefined && input.workflow !== task.workflow_slug;
    if (workflowChanges && (await hasAnyRun(tx, taskId))) throw invalidState("the workflow can change only before the first run");
    const dependsOn = input.depends_on === undefined ? task.depends_on : await validatedDependsOn(tx, user.userId, taskId, input.depends_on);
    await updateTask(tx, taskId, {
      content: input.content ?? task.content,
      priority: input.priority ?? task.priority,
      workflow: input.workflow ?? task.workflow_slug,
      dependsOn,
      size: input.size === undefined ? task.size : input.size,
    });
    return ok(await loadTask(tx, user.userId, taskId));
  });
}
