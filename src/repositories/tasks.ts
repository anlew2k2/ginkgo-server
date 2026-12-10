// Tasks and their derived view (K2): status and reason come from the newest run, never stored.
import type { QuestionRecord, TaskRecord } from "../domain/entities.ts";
import type { Priority, RunReason, RunStatus, TaskStatus } from "../domain/vocabulary.ts";
import { RUN_REASONS, RUN_STATUSES, TASK_STATUSES } from "../domain/vocabulary.ts";
import { asBoolean, asNullableOneOf, asNullableString, asOneOf, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeQuestion, decodeTask } from "./rows.ts";

export interface TaskView {
  task: TaskRecord;
  status: TaskStatus;
  latest_run_id: string | null;
  run_status: RunStatus | null;
  run_reason: RunReason | null;
  no_eligible_worker: boolean;
  /** Keyset position: microseconds since the epoch of `created_at`. */
  created_us: string;
}

export async function insertTask(
  db: Db,
  input: { userId: string; content: string; priority: Priority; workflow: string },
): Promise<TaskRecord> {
  const rows = await db<DbRow[]>`insert into tasks (user_id, content, priority, workflow_slug)
    values (${input.userId}, ${input.content}, ${input.priority}, ${input.workflow}) returning *`;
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

export async function findTask(db: Db, taskId: string): Promise<TaskRecord | null> {
  const rows = await db<DbRow[]>`select * from tasks where task_id = ${taskId}`;
  const row = rows[0];
  return row === undefined ? null : decodeTask(row);
}

export async function updateTask(
  db: Db,
  taskId: string,
  patch: { content: string; priority: Priority; workflow: string },
): Promise<TaskRecord> {
  const rows = await db<DbRow[]>`update tasks set content = ${patch.content}, priority = ${patch.priority},
      workflow_slug = ${patch.workflow}, updated_at = clock_timestamp()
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
    no_eligible_worker: row["no_eligible_worker"] === null ? false : asBoolean(row["no_eligible_worker"], "task.no_eligible_worker"),
    created_us: asString(row["created_us"], "task.created_us"),
  };
}

export interface TaskViewQuery {
  userId: string;
  taskId: string | null;
  status: TaskStatus | null;
  after: { createdUs: string; taskId: string } | null;
  limit: number;
}

/** Task views of one user, newest first, with keyset pagination. */
export async function listTaskViews(db: Db, query: TaskViewQuery): Promise<TaskView[]> {
  const afterUs = query.after?.createdUs ?? null;
  const afterId = query.after?.taskId ?? null;
  const rows = await db<DbRow[]>`
    with base as (
      select t.*, r.run_id as latest_run_id, r.status as run_status, r.reason as run_reason, r.no_eligible_worker,
        case when r.run_id is null then 'TODO' when r.status = 'RUNNING' then 'IN_PROGRESS' else r.status end as derived_status,
        ((extract(epoch from t.created_at) * 1000000)::bigint)::text as created_us
      from tasks t
      left join lateral (
        select x.run_id, x.status, x.reason,
          (x.status = 'RUNNING'
            and (exists (select 1 from steps s where s.run_id = x.run_id and s.status = 'READY')
              or (exists (select 1 from steps s where s.run_id = x.run_id and s.merge_state = 'PENDING')
                and not exists (select 1 from attempts a where a.run_id = x.run_id and a.kind = 'MERGE' and a.status = 'RUNNING')))
            and exists (select 1 from run_worker_exclusions e where e.run_id = x.run_id)
            and not exists (select 1 from workers w where not exists (
              select 1 from run_worker_exclusions e where e.run_id = x.run_id and e.worker_id = w.worker_id))) as no_eligible_worker
        from runs x where x.task_id = t.task_id order by x.started_at desc, x.run_id desc limit 1
      ) r on true
      where t.user_id = ${query.userId}
        and (${query.taskId}::uuid is null or t.task_id = ${query.taskId}::uuid)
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
