// Run list items of searchRuns (API 3.4, protocol §14): one statement per page, every derived field computed in SQL,
// keyset-paged by (started_at, run_id) descending. Reads lock nothing. started_at and status_since also come as
// microseconds since the epoch, the precision the time filters compare. ready_since is the earliest, across the
// run's READY steps, of each step's latest READY transition by id (ids, not clock times, order transitions).
import type { RunRecord } from "../domain/entities.ts";
import { ACTIVE_RUN_STATUSES, PRIORITIES, TASK_STATUSES, type Priority, type RunStatus, type TaskStatus } from "../domain/vocabulary.ts";
import { asDate, asInteger, asNullableDate, asNullableString, asOneOf, asString } from "../lib/decode.ts";
import { isoFromEpochMicros } from "../lib/timestamp.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeRun } from "./rows.ts";

export interface RunningAttemptRow {
  attempt_id: string;
  step_id: string;
  started_at: Date;
  lease_expires_at: Date;
}

export interface RunListRow {
  run: RunRecord;
  /** Name of the run's worker (the holder, or the last holder of a finished run); null without one. */
  workerName: string | null;
  workerLastSeenAt: Date | null;
  taskTitle: string;
  taskStatus: TaskStatus;
  priority: Priority;
  currentStageId: string | null;
  openQuestionCount: number;
  readyStepCount: number;
  readySince: Date | null;
  /** The hold's end while the run is active and held; otherwise null. */
  holdExpiresAt: Date | null;
  runningAttempt: RunningAttemptRow | null;
  /** Keyset position and exact start: microseconds since the epoch of `started_at`. */
  startedUs: string;
  /** Run status since (latest run transition, else started_at), in microseconds since the epoch. */
  statusSinceUs: string;
}

export interface RunSearchFilter {
  userId: string;
  statuses: readonly RunStatus[] | null;
  workflow: string | null;
  workflowVersion: string | null;
  startedAfter: string | null;
  startedBefore: string | null;
  latestOnly: boolean;
  statusChangedAfter: string | null;
  /** Keyset: rows strictly after this position in (started_at, run_id) descending order. */
  after: { startedUs: string; runId: string } | null;
  limit: number;
}

/** The caller's runs matching the filter, newest first. */
export async function searchRunRows(db: Db, filter: RunSearchFilter): Promise<RunListRow[]> {
  const statuses = filter.statuses === null ? null : [...filter.statuses];
  // The exact start of the cursor's run as UTC text: PostgreSQL parses it without the rounding of interval arithmetic.
  const afterAt = filter.after === null ? null : isoFromEpochMicros(filter.after.startedUs);
  const afterId = filter.after?.runId ?? null;
  const rows = await db<DbRow[]>`
    select r.*,
      left(substring(t.content from E'^[^\\r\\n]*'), 200) as task_title,
      t.priority as task_priority,
      case when lr.status = 'RUNNING' then 'IN_PROGRESS' else lr.status end as task_status,
      (select st.stage_id from stages st where st.run_id = r.run_id and st.status = 'RUNNING'
        order by st.stage_index desc limit 1) as current_stage_id,
      (select count(*) from questions q where q.run_id = r.run_id and q.closed_at is null)::int as open_question_count,
      (select count(*) from steps s where s.run_id = r.run_id and s.status = 'READY')::int as ready_step_count,
      (select min((select tr.at from transitions tr
          where tr.run_id = s.run_id and tr.entity_kind = 'step' and tr.entity_id = s.step_id and tr.to_status = 'READY'
          order by tr.transition_id desc limit 1))
        from steps s where s.run_id = r.run_id and s.status = 'READY') as ready_since,
      case when r.worker_id is not null and r.status = any(${[...ACTIVE_RUN_STATUSES]}::text[]) then r.hold_expires_at end as held_until,
      w.name as worker_name,
      w.last_seen_at as worker_last_seen_at,
      ra.attempt_id as running_attempt_id, ra.step_id as running_step_id,
      ra.started_at as running_started_at, ra.lease_expires_at as running_lease_expires_at,
      ((extract(epoch from r.started_at) * 1000000)::bigint)::text as started_us,
      ((extract(epoch from coalesce(rt.at, r.started_at)) * 1000000)::bigint)::text as status_since_us
    from runs r
    join tasks t on t.task_id = r.task_id
    join lateral (
      select x.run_id, x.status from runs x where x.task_id = r.task_id order by x.started_at desc, x.run_id desc limit 1
    ) lr on true
    left join lateral (
      select tr.at from transitions tr where tr.run_id = r.run_id and tr.entity_kind = 'run' order by tr.transition_id desc limit 1
    ) rt on true
    left join workers w on w.worker_id = r.worker_id
    left join attempts ra on ra.run_id = r.run_id and ra.status = 'RUNNING'
    where t.user_id = ${filter.userId}
      and (${statuses}::text[] is null or r.status = any(${statuses}::text[]))
      and (${filter.workflow}::text is null or r.workflow_slug = ${filter.workflow}::text)
      and (${filter.workflowVersion}::text is null or r.workflow_version = ${filter.workflowVersion}::text)
      and (${filter.startedAfter}::timestamptz is null or r.started_at > ${filter.startedAfter}::timestamptz)
      and (${filter.startedBefore}::timestamptz is null or r.started_at < ${filter.startedBefore}::timestamptz)
      and (not ${filter.latestOnly}::boolean or r.run_id = lr.run_id)
      and (${filter.statusChangedAfter}::timestamptz is null or coalesce(rt.at, r.started_at) > ${filter.statusChangedAfter}::timestamptz)
      and (${afterAt}::timestamptz is null or (r.started_at, r.run_id) < (${afterAt}::timestamptz, ${afterId}::uuid))
    order by r.started_at desc, r.run_id desc
    limit ${filter.limit}`;
  return rows.map(decodeRunListRow);
}

function decodeRunningAttempt(row: DbRow): RunningAttemptRow | null {
  const attemptId = asNullableString(row["running_attempt_id"], "running_attempt.attempt_id");
  if (attemptId === null) return null;
  return {
    attempt_id: attemptId,
    step_id: asString(row["running_step_id"], "running_attempt.step_id"),
    started_at: asDate(row["running_started_at"], "running_attempt.started_at"),
    lease_expires_at: asDate(row["running_lease_expires_at"], "running_attempt.lease_expires_at"),
  };
}

function decodeRunListRow(row: DbRow): RunListRow {
  return {
    run: decodeRun(row),
    workerName: asNullableString(row["worker_name"], "run.worker_name"),
    workerLastSeenAt: asNullableDate(row["worker_last_seen_at"], "run.worker_last_seen_at"),
    taskTitle: asString(row["task_title"], "run.task_title"),
    taskStatus: asOneOf(row["task_status"], TASK_STATUSES, "run.task_status"),
    priority: asOneOf(row["task_priority"], PRIORITIES, "run.priority"),
    currentStageId: asNullableString(row["current_stage_id"], "run.current_stage_id"),
    openQuestionCount: asInteger(row["open_question_count"], "run.open_question_count"),
    readyStepCount: asInteger(row["ready_step_count"], "run.ready_step_count"),
    readySince: asNullableDate(row["ready_since"], "run.ready_since"),
    holdExpiresAt: asNullableDate(row["held_until"], "run.hold_expires_at"),
    runningAttempt: decodeRunningAttempt(row),
    startedUs: asString(row["started_us"], "run.started_us"),
    statusSinceUs: asString(row["status_since_us"], "run.status_since_us"),
  };
}
