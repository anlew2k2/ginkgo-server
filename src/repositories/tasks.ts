// Tasks and their derived view (K2): status and reason come from the newest run, never stored.
import type { QuestionRecord, TaskRecord } from "../domain/entities.ts";
import type { Priority, RunReason, RunStatus, TaskSize, TaskStatus } from "../domain/vocabulary.ts";
import { RUN_REASONS, RUN_STATUSES, TASK_STATUSES } from "../domain/vocabulary.ts";
import { asDate, asNullableOneOf, asNullableString, asOneOf, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeQuestion, decodeTask } from "./rows.ts";

export interface TaskView {
  task: TaskRecord;
  status: TaskStatus;
  latest_run_id: string | null;
  run_status: RunStatus | null;
  run_reason: RunReason | null;
  /** Workflow version pinned by the newest run; null without a run. */
  latest_run_workflow_version: string | null;
  /** `created_at` without a run, else the time of the newest run's latest status transition (protocol §14). */
  status_since: Date;
  /** Keyset position: microseconds since the epoch of `created_at`. */
  created_us: string;
}

export async function insertTask(
  db: Db,
  input: { userId: string; content: string; priority: Priority; workflow: string; dependsOn: string[]; size: TaskSize | null },
): Promise<TaskRecord> {
  const rows = await db<DbRow[]>`insert into tasks (user_id, content, priority, workflow_slug, depends_on, size)
    values (${input.userId}, ${input.content}, ${input.priority}, ${input.workflow}, ${input.dependsOn}::uuid[], ${input.size})
    returning *`;
  const row = rows[0];
  if (row === undefined) throw new Error("insert into tasks returned no row");
  return decodeTask(row);
}

/** Locks the task row of the user; null when it does not exist or belongs to someone else. */
export async function lockTask(db: Db, taskId: string, userId: string): Promise<TaskRecord | null> {
  const rows = await db<DbRow[]>`select * from tasks where task_id = ${taskId} and user_id = ${userId} for update`;
  const row = rows[0];
  return row === undefined ? null : decodeTask(row);
}

/** Locks the given tasks of the user in `task_id` order (deadlock-safe). Missing ids are skipped. */
export async function lockTasksOfUser(db: Db, userId: string, taskIds: readonly string[]): Promise<TaskRecord[]> {
  if (taskIds.length === 0) return [];
  const ordered = [...new Set(taskIds)].toSorted();
  const rows = await db<DbRow[]>`select * from tasks
    where user_id = ${userId} and task_id = any(${ordered}::uuid[])
    order by task_id for update`;
  return rows.map(decodeTask);
}

/**
 * Serialises depends_on writes and dependency promotion for one user (FD3/FD4). Key is stable for the uuid string.
 */
export async function lockUserTaskGraph(db: Db, userId: string): Promise<void> {
  await db`select pg_advisory_xact_lock(hashtextextended(${userId}::text, 0))`;
}

export async function findTask(db: Db, taskId: string): Promise<TaskRecord | null> {
  const rows = await db<DbRow[]>`select * from tasks where task_id = ${taskId}`;
  const row = rows[0];
  return row === undefined ? null : decodeTask(row);
}

/** Tasks of the user whose ids are listed; missing ids are absent from the result. */
export async function findTasksOfUser(db: Db, userId: string, taskIds: readonly string[]): Promise<TaskRecord[]> {
  if (taskIds.length === 0) return [];
  const rows = await db<DbRow[]>`select * from tasks where user_id = ${userId} and task_id = any(${[...taskIds]}::uuid[])`;
  return rows.map(decodeTask);
}

/** Every task of the user with its depends_on, for cycle checks (FD3). */
export async function listTaskDepsOfUser(db: Db, userId: string): Promise<Map<string, string[]>> {
  const rows = await db<DbRow[]>`select task_id, depends_on from tasks where user_id = ${userId}`;
  const out = new Map<string, string[]>();
  for (const row of rows) {
    const dependsOn = row["depends_on"];
    out.set(
      asString(row["task_id"], "tasks.task_id"),
      Array.isArray(dependsOn) ? dependsOn.map((id, index) => asString(id, `tasks.depends_on[${index}]`)) : [],
    );
  }
  return out;
}

/** Tasks that list `dependencyId` in depends_on. */
export async function listTasksDependingOn(db: Db, dependencyId: string): Promise<TaskRecord[]> {
  const rows = await db<DbRow[]>`select * from tasks where depends_on @> array[${dependencyId}::uuid]`;
  return rows.map(decodeTask);
}

export async function updateTask(
  db: Db,
  taskId: string,
  patch: { content: string; priority: Priority; workflow: string; dependsOn: string[]; size: TaskSize | null },
): Promise<TaskRecord> {
  const rows = await db<DbRow[]>`update tasks set content = ${patch.content}, priority = ${patch.priority},
      workflow_slug = ${patch.workflow}, depends_on = ${patch.dependsOn}::uuid[], size = ${patch.size},
      updated_at = clock_timestamp(),
      -- R-8: only a change of what the task asks for invalidates a resume.
      content_updated_at = case when content is distinct from ${patch.content} or workflow_slug is distinct from ${patch.workflow}
          or depends_on is distinct from ${patch.dependsOn}::uuid[] then clock_timestamp() else content_updated_at end
    where task_id = ${taskId} returning *`;
  const row = rows[0];
  if (row === undefined) throw new Error(`task ${taskId} vanished during update`);
  return decodeTask(row);
}

/** Takes the next task-scoped question number (O6). */
export async function takeQuestionNumber(db: Db, taskId: string): Promise<number> {
  const rows = await db<DbRow[]>`update tasks set next_question_number = next_question_number + 1
    where task_id = ${taskId} returning next_question_number - 1 as number`;
  const value = rows[0]?.["number"];
  if (typeof value !== "number") throw new Error(`task ${taskId} has no question counter`);
  return value;
}

function decodeView(row: DbRow): TaskView {
  return {
    task: decodeTask(row),
    status: asOneOf(row["derived_status"], TASK_STATUSES, "task.status"),
    latest_run_id: asNullableString(row["latest_run_id"], "task.latest_run_id"),
    run_status: asNullableOneOf(row["run_status"], RUN_STATUSES, "task.run_status"),
    run_reason: asNullableOneOf(row["run_reason"], RUN_REASONS, "task.run_reason"),
    latest_run_workflow_version: asNullableString(row["latest_run_workflow_version"], "task.latest_run_workflow_version"),
    status_since: asDate(row["status_since"], "task.status_since"),
    created_us: asString(row["created_us"], "task.created_us"),
  };
}

export interface TaskViewQuery {
  userId: string;
  taskId: string | null;
  status: TaskStatus | null;
  after: { createdUs: string; taskId: string } | null;
  limit: number;
  /** API 3.4 filters (protocol §14); omitted means no filter. */
  taskIds?: readonly string[] | null;
  dependsOn?: string | null;
  updatedAfter?: string | null;
}

/** Task views of one user, newest first, with keyset pagination. */
export async function listTaskViews(db: Db, query: TaskViewQuery): Promise<TaskView[]> {
  const afterUs = query.after?.createdUs ?? null;
  const afterId = query.after?.taskId ?? null;
  const taskIds = query.taskIds === undefined || query.taskIds === null ? null : [...query.taskIds];
  const dependsOn = query.dependsOn ?? null;
  const updatedAfter = query.updatedAfter ?? null;
  const rows = await db<DbRow[]>`
    with base as (
      select t.*, r.run_id as latest_run_id, r.status as run_status, r.reason as run_reason,
        r.workflow_version as latest_run_workflow_version, coalesce(rt.at, r.started_at, t.created_at) as status_since,
        case when r.run_id is null then 'TODO' when r.status = 'RUNNING' then 'IN_PROGRESS' else r.status end as derived_status,
        ((extract(epoch from t.created_at) * 1000000)::bigint)::text as created_us
      from tasks t
      left join lateral (
        select x.run_id, x.status, x.reason, x.workflow_version, x.started_at
        from runs x where x.task_id = t.task_id order by x.started_at desc, x.run_id desc limit 1
      ) r on true
      left join lateral (
        select tr.at from transitions tr
        where tr.run_id = r.run_id and tr.entity_kind = 'run' order by tr.transition_id desc limit 1
      ) rt on true
      where t.user_id = ${query.userId}
        and (${query.taskId}::uuid is null or t.task_id = ${query.taskId}::uuid)
        and (${taskIds}::uuid[] is null or t.task_id = any(${taskIds}::uuid[]))
        and (${dependsOn}::uuid is null or t.depends_on @> array[${dependsOn}::uuid])
        and (${updatedAfter}::timestamptz is null or t.updated_at > ${updatedAfter}::timestamptz)
    )
    select * from base
    where (${query.status}::text is null or derived_status = ${query.status}::text)
      and (${afterUs}::bigint is null
        or (created_at, task_id) < (timestamptz 'epoch' + ${afterUs}::bigint * interval '1 microsecond', ${afterId}::uuid))
    order by created_at desc, task_id desc
    limit ${query.limit}`;
  return rows.map(decodeView);
}

/** Open questions of the given tasks, by task then number. */
export async function openQuestionsOfTasks(db: Db, taskIds: readonly string[]): Promise<QuestionRecord[]> {
  if (taskIds.length === 0) return [];
  const rows = await db<DbRow[]>`select * from questions
    where task_id = any(${[...taskIds]}::uuid[]) and closed_at is null order by task_id, number`;
  return rows.map(decodeQuestion);
}
