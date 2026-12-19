// Runs. Every mutation of a run happens after `lockRun` in the same transaction (protocol §13).
import { HOLD_SECONDS } from "../config/defaults.ts";
import type { RunRecord } from "../domain/entities.ts";
import type { LimitsInput } from "../domain/requests.ts";
import { RUN_STATUSES, type RunReason, type RunStatus } from "../domain/vocabulary.ts";
import { asNullableDate, asOneOf, asString } from "../lib/decode.ts";
import { jsonParam, type Db, type DbRow } from "./db.ts";
import { decodeRun } from "./rows.ts";

export interface NewRun {
  taskId: string;
  workflowSlug: string;
  workflowVersion: string;
  workflowHash: string;
  stageCount: number;
  limits: LimitsInput;
  /** Initial status: RUNNING, WAITING_FOR_DEPS, or FAILED (FD4). */
  status?: RunStatus;
  /** API 3.5: the run this one resumes (its closed stages are carried over). */
  resumedFromRunId?: string | null;
  reason?: RunReason | null;
}

export async function insertRun(db: Db, run: NewRun): Promise<RunRecord> {
  const status = run.status ?? "RUNNING";
  const reason = run.reason === undefined ? null : run.reason;
  const terminal = status === "DONE" || status === "FAILED" || status === "CANCELLED";
  const rows = await db<DbRow[]>`insert into runs (task_id, status, reason, workflow_slug, workflow_version, workflow_hash, stage_count,
      step_attempts, infra_attempts, max_plan_steps, max_replans, step_timeout_minutes, resumed_from_run_id, finished_at)
    values (${run.taskId}, ${status}, ${reason}, ${run.workflowSlug}, ${run.workflowVersion}, ${run.workflowHash}, ${run.stageCount},
      ${run.limits.step_attempts}, ${run.limits.infra_attempts}, ${run.limits.max_plan_steps}, ${run.limits.max_replans},
      ${run.limits.step_timeout_minutes}, ${run.resumedFromRunId ?? null}, case when ${terminal}::boolean then clock_timestamp() else null end)
    returning *`;
  const row = rows[0];
  if (row === undefined) throw new Error("insert into runs returned no row");
  return decodeRun(row);
}

export async function lockRun(db: Db, runId: string): Promise<RunRecord | null> {
  const rows = await db<DbRow[]>`select * from runs where run_id = ${runId} for update`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}

export async function findRun(db: Db, runId: string): Promise<RunRecord | null> {
  const rows = await db<DbRow[]>`select * from runs where run_id = ${runId}`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}

/** The run if its task belongs to the user (tenancy, protocol §2). */
export async function findRunOfUser(db: Db, runId: string, userId: string): Promise<RunRecord | null> {
  const rows = await db<DbRow[]>`select r.* from runs r join tasks t on t.task_id = r.task_id
    where r.run_id = ${runId} and t.user_id = ${userId}`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}

export async function listRunsOfTask(db: Db, taskId: string): Promise<RunRecord[]> {
  const rows = await db<DbRow[]>`select * from runs where task_id = ${taskId} order by started_at desc, run_id desc`;
  return rows.map(decodeRun);
}

export async function findActiveRunOfTask(db: Db, taskId: string): Promise<RunRecord | null> {
  const rows = await db<DbRow[]>`select * from runs
    where task_id = ${taskId} and status in ('RUNNING', 'WAITING_FOR_HITL', 'WAITING_FOR_DEPS', 'CANCELLING')`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}

export async function hasAnyRun(db: Db, taskId: string): Promise<boolean> {
  const rows = await db<DbRow[]>`select 1 from runs where task_id = ${taskId} limit 1`;
  return rows.length > 0;
}

/** Sets status (and finished_at for terminal statuses). `reason` undefined keeps the stored reason. */
export async function setRunStatus(db: Db, runId: string, status: RunStatus, reason?: RunReason | null): Promise<void> {
  const terminal = status === "DONE" || status === "FAILED" || status === "CANCELLED";
  if (reason === undefined) {
    await db`update runs set status = ${status},
        finished_at = case when ${terminal}::boolean then clock_timestamp() else null end
      where run_id = ${runId}`;
    return;
  }
  await db`update runs set status = ${status}, reason = ${reason},
      finished_at = case when ${terminal}::boolean then clock_timestamp() else null end
    where run_id = ${runId}`;
}

export async function setRunReason(db: Db, runId: string, reason: RunReason): Promise<void> {
  await db`update runs set reason = ${reason} where run_id = ${runId}`;
}

/** NG8, NG9: the worker now holds the run for HOLD_SECONDS; null returns the run to the pool. */
export async function setRunWorker(db: Db, runId: string, workerId: string | null): Promise<void> {
  await db`update runs set worker_id = ${workerId},
      hold_expires_at = case when ${workerId}::uuid is null then null else clock_timestamp() + ${HOLD_SECONDS} * interval '1 second' end
    where run_id = ${runId}`;
}

/** NG9: renews the hold when `workerId` still holds the non-terminal run; otherwise changes nothing. */
export async function extendHold(db: Db, runId: string, workerId: string): Promise<void> {
  await db`update runs set hold_expires_at = clock_timestamp() + ${HOLD_SECONDS} * interval '1 second'
    where run_id = ${runId} and worker_id = ${workerId} and status in ('RUNNING', 'WAITING_FOR_HITL', 'WAITING_FOR_DEPS', 'CANCELLING')`;
}

/**
 * Non-terminal held runs whose hold has passed and that run no attempt (NG9), optionally limited to runs or to the runs
 * of a user's tasks, oldest hold first.
 */
export async function findLapsedHolds(db: Db, filter: { runIds?: readonly string[]; userId?: string; taskId?: string }, limit: number): Promise<string[]> {
  const runIds = filter.runIds === undefined ? null : [...filter.runIds];
  const rows = await db<DbRow[]>`select r.run_id from runs r join tasks t on t.task_id = r.task_id
    where r.worker_id is not null and r.status in ('RUNNING', 'WAITING_FOR_HITL', 'CANCELLING')
      and r.hold_expires_at <= clock_timestamp()
      and not exists (select 1 from attempts a where a.run_id = r.run_id and a.status = 'RUNNING')
      and (${runIds}::uuid[] is null or r.run_id = any(${runIds}::uuid[]))
      and (${filter.userId ?? null}::uuid is null or t.user_id = ${filter.userId ?? null}::uuid)
      and (${filter.taskId ?? null}::uuid is null or t.task_id = ${filter.taskId ?? null}::uuid)
    order by r.hold_expires_at limit ${limit}`;
  return rows.map((row) => asString(row["run_id"], "runs.run_id"));
}

/** True when the locked run's hold has passed (database time). */
export async function holdPassed(db: Db, runId: string): Promise<boolean> {
  const rows = await db<DbRow[]>`select hold_expires_at <= clock_timestamp() as passed from runs where run_id = ${runId}`;
  return rows[0]?.["passed"] === true;
}

export interface RunStatusRecord {
  run_id: string;
  status: RunRecord["status"];
  finished_at: Date | null;
}

/** NG10: status of the given runs in which the worker has at least one attempt, by run id. */
export async function runStatusesForWorker(db: Db, workerId: string, runIds: readonly string[]): Promise<RunStatusRecord[]> {
  const rows = await db<DbRow[]>`select r.run_id, r.status, r.finished_at from runs r
    where r.run_id = any(${[...runIds]}::uuid[])
      and exists (select 1 from attempts a where a.run_id = r.run_id and a.worker_id = ${workerId})
    order by r.run_id`;
  return rows.map((row) => ({
    run_id: asString(row["run_id"], "runs.run_id"),
    status: asOneOf(row["status"], RUN_STATUSES, "runs.status"),
    finished_at: asNullableDate(row["finished_at"], "runs.finished_at"),
  }));
}

/** Increments `replans_used` and returns the new value. */
export async function takeReplan(db: Db, runId: string): Promise<number> {
  const rows = await db<DbRow[]>`update runs set replans_used = replans_used + 1 where run_id = ${runId} returning replans_used`;
  const value = rows[0]?.["replans_used"];
  if (typeof value !== "number") throw new Error(`run ${runId} has no replan counter`);
  return value;
}

/** Reserves `count` consecutive step ordinals and returns the first. */
export async function reserveOrdinals(db: Db, runId: string, count: number): Promise<number> {
  const rows = await db<DbRow[]>`update runs set next_ordinal = next_ordinal + ${count} where run_id = ${runId}
    returning next_ordinal - ${count}::int as first`;
  const value = rows[0]?.["first"];
  if (typeof value !== "number") throw new Error(`run ${runId} has no ordinal counter`);
  return value;
}

export async function insertEvent(db: Db, runId: string, kind: string, payload: Record<string, unknown>): Promise<void> {
  await db`insert into events (run_id, kind, payload) values (${runId}, ${kind}, ${jsonParam(db, payload)}::jsonb)`;
}
