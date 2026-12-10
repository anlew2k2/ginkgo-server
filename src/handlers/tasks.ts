// Backlog operations (O9): create, list, get, update, and the workflow list.
import { ApiError, invalidRequest, invalidState, notFound } from "../domain/errors.ts";
import type { TaskCreateInput, TaskListQuery, TaskUpdateInput } from "../domain/requests.ts";
import { TASK_STATUSES, type TaskStatus } from "../domain/vocabulary.ts";
import { canonicalJson, sha256Hex } from "../lib/hash.ts";
import type { Db } from "../repositories/db.ts";
import { findActiveRunOfTask, hasAnyRun } from "../repositories/runs.ts";
import { insertTask, listTaskViews, lockTask, openQuestionsOfTasks, updateTask, type TaskView } from "../repositories/tasks.ts";
import type { HandlerDeps, UserCaller } from "./context.ts";
import { expireLapsed } from "./engine/expiry.ts";
import { idempotent, replayIfKnown, type JsonResult } from "./idempotency.ts";
import { ok, transact } from "./transaction.ts";
import { taskBody, type TaskBody } from "./views.ts";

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

async function requireKnownWorkflow(deps: HandlerDeps, slug: string): Promise<void> {
  const entries = await deps.catalog.registry();
  if (entries.some((entry) => entry.slug === slug)) return;
  throw new ApiError("WORKFLOW_UNKNOWN", `unknown workflow ${slug}`, { details: { slugs: entries.map((entry) => entry.slug) } });
}

async function taskBodies(db: Db, views: readonly TaskView[]): Promise<TaskBody[]> {
  const questions = await openQuestionsOfTasks(db, views.map((view) => view.task.task_id));
  return views.map((view) => taskBody(view, questions.filter((question) => question.task_id === view.task.task_id)));
}

async function loadTask(db: Db, userId: string, taskId: string): Promise<TaskBody> {
  const views = await listTaskViews(db, { userId, taskId, status: null, after: null, limit: 1 });
  const [body] = await taskBodies(db, views);
  if (body === undefined) throw notFound("task");
  return body;
}

export async function createTask(deps: HandlerDeps, user: UserCaller, input: TaskCreateInput, key: string | null): Promise<JsonResult> {
  const ref = key === null ? null : { userId: user.userId, operation: "createTask", key, requestHash: sha256Hex(canonicalJson(input)) };
  const replay = await replayIfKnown(deps, ref);
  if (replay !== null) return replay;
  await requireKnownWorkflow(deps, input.workflow);
  return idempotent(deps, "create-task", ref, async (tx) => {
    const task = await insertTask(tx, { userId: user.userId, content: input.content, priority: input.priority, workflow: input.workflow });
    return { status: 201, body: await loadTask(tx, user.userId, task.task_id) };
  });
}

export async function getTask(deps: HandlerDeps, user: UserCaller, taskId: string): Promise<TaskBody> {
  await expireLapsed(deps, { userId: user.userId, taskId });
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

export async function listTasks(
  deps: HandlerDeps,
  user: UserCaller,
  query: TaskListQuery,
): Promise<{ tasks: TaskBody[]; next_cursor: string | null }> {
  const status = query.status === null ? null : (TASK_STATUSES.find((candidate) => candidate === query.status) ?? null);
  if (query.status !== null && status === null) throw invalidRequest("status is not a task status");
  await expireLapsed(deps, { userId: user.userId });
  const views = await listTaskViews(deps.sql, {
    userId: user.userId,
    taskId: null,
    status: status satisfies TaskStatus | null,
    after: query.cursor === null ? null : decodeCursor(query.cursor),
    limit: query.limit + 1,
  });
  const page = views.slice(0, query.limit);
  const last = page.at(-1);
  return { tasks: await taskBodies(deps.sql, page), next_cursor: views.length > query.limit && last !== undefined ? encodeCursor(last) : null };
}

export async function updateTaskFields(deps: HandlerDeps, user: UserCaller, taskId: string, input: TaskUpdateInput): Promise<TaskBody> {
  if (input.workflow !== undefined) await requireKnownWorkflow(deps, input.workflow);
  return transact(deps, "update-task", async (tx) => {
    const task = await lockTask(tx, taskId, user.userId);
    if (task === null) throw notFound("task");
    if ((await findActiveRunOfTask(tx, taskId)) !== null) throw invalidState("the task has an active run");
    const workflowChanges = input.workflow !== undefined && input.workflow !== task.workflow_slug;
    if (workflowChanges && (await hasAnyRun(tx, taskId))) throw invalidState("the workflow can change only before the first run");
    await updateTask(tx, taskId, {
      content: input.content ?? task.content,
      priority: input.priority ?? task.priority,
      workflow: input.workflow ?? task.workflow_slug,
    });
    return ok(await loadTask(tx, user.userId, taskId));
  });
}
