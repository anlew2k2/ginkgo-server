// Worker summaries of listWorkers (API 3.4, protocol §14): a user's workers, the runs they hold and the attempts they
// run for that user's tasks (newest first, capped per worker), and counts of the work they carry for other users'
// tasks (share mode). Never reads or returns a token hash. Reads lock nothing.
import { ACTIVE_RUN_STATUSES } from "../domain/vocabulary.ts";
import { asDate, asInteger, asNullableDate, asNullableString, asString } from "../lib/decode.ts";
import type { Db, DbRow } from "./db.ts";

export interface WorkerRow {
  worker_id: string;
  name: string;
  last_seen_at: Date | null;
  /** `worker_version` of the worker's newest attempt; null before its first attempt. */
  last_version: string | null;
  created_at: Date;
}

export interface HeldRunRow {
  worker_id: string;
  run_id: string;
  task_id: string;
  hold_expires_at: Date | null;
}

export interface RunningAttemptOfWorkerRow {
  worker_id: string;
  attempt_id: string;
  run_id: string;
  step_id: string;
  started_at: Date;
  lease_expires_at: Date;
}

/** Counts per worker of the work it carries: for the user's tasks, and for other users' tasks. */
export interface WorkerLoadRow {
  worker_id: string;
  held_runs: number;
  foreign_held_runs: number;
  running_attempts: number;
  foreign_running_attempts: number;
}

/** The user's workers, oldest first by (created_at, worker_id); at most `limit`. */
export async function workersOfUser(db: Db, userId: string, limit: number): Promise<WorkerRow[]> {
  const rows = await db<DbRow[]>`select w.worker_id, w.name, w.last_seen_at, w.created_at,
      (select a.worker_version from attempts a where a.worker_id = w.worker_id
        order by a.started_at desc, a.attempt_id desc limit 1) as last_version
    from workers w where w.user_id = ${userId}
    order by w.created_at, w.worker_id limit ${limit}`;
  return rows.map((row) => ({
    worker_id: asString(row["worker_id"], "workers.worker_id"),
    name: asString(row["name"], "workers.name"),
    last_seen_at: asNullableDate(row["last_seen_at"], "workers.last_seen_at"),
    last_version: asNullableString(row["last_version"], "workers.last_version"),
    created_at: asDate(row["created_at"], "workers.created_at"),
  }));
}

/** Active runs of the user's tasks held by the given workers, newest first, at most `perWorker` per worker. */
export async function heldRunsOfWorkers(db: Db, userId: string, workerIds: readonly string[], perWorker: number): Promise<HeldRunRow[]> {
  if (workerIds.length === 0) return [];
  const rows = await db<DbRow[]>`select worker_id, run_id, task_id, hold_expires_at from (
      select r.worker_id, r.run_id, r.task_id, r.hold_expires_at,
        row_number() over (partition by r.worker_id order by r.started_at desc, r.run_id desc) as position
      from runs r join tasks t on t.task_id = r.task_id
      where r.worker_id = any(${[...workerIds]}::uuid[]) and t.user_id = ${userId} and r.status = any(${[...ACTIVE_RUN_STATUSES]}::text[])
    ) held where position <= ${perWorker} order by worker_id, position`;
  return rows.map((row) => ({
    worker_id: asString(row["worker_id"], "runs.worker_id"),
    run_id: asString(row["run_id"], "runs.run_id"),
    task_id: asString(row["task_id"], "runs.task_id"),
    hold_expires_at: asNullableDate(row["hold_expires_at"], "runs.hold_expires_at"),
  }));
}

/** RUNNING attempts of the user's tasks run by the given workers, newest first, at most `perWorker` per worker. */
export async function runningAttemptsOfWorkers(db: Db, userId: string, workerIds: readonly string[], perWorker: number): Promise<RunningAttemptOfWorkerRow[]> {
  if (workerIds.length === 0) return [];
  const rows = await db<DbRow[]>`select worker_id, attempt_id, run_id, step_id, started_at, lease_expires_at from (
      select a.worker_id, a.attempt_id, a.run_id, a.step_id, a.started_at, a.lease_expires_at,
        row_number() over (partition by a.worker_id order by a.started_at desc, a.attempt_id desc) as position
      from attempts a join runs r on r.run_id = a.run_id join tasks t on t.task_id = r.task_id
      where a.worker_id = any(${[...workerIds]}::uuid[]) and t.user_id = ${userId} and a.status = 'RUNNING'
    ) running where position <= ${perWorker} order by worker_id, position`;
  return rows.map((row) => ({
    worker_id: asString(row["worker_id"], "attempts.worker_id"),
    attempt_id: asString(row["attempt_id"], "attempts.attempt_id"),
    run_id: asString(row["run_id"], "attempts.run_id"),
    step_id: asString(row["step_id"], "attempts.step_id"),
    started_at: asDate(row["started_at"], "attempts.started_at"),
    lease_expires_at: asDate(row["lease_expires_at"], "attempts.lease_expires_at"),
  }));
}

/** Counts of held active runs and RUNNING attempts per worker, split by whether the task belongs to the user. */
export async function loadOfWorkers(db: Db, userId: string, workerIds: readonly string[]): Promise<WorkerLoadRow[]> {
  if (workerIds.length === 0) return [];
  const rows = await db<DbRow[]>`select w.worker_id, held.mine as held_runs, held.theirs as foreign_held_runs,
      running.mine as running_attempts, running.theirs as foreign_running_attempts
    from workers w
    join lateral (
      select count(*) filter (where t.user_id = ${userId})::int as mine, count(*) filter (where t.user_id <> ${userId})::int as theirs
      from runs r join tasks t on t.task_id = r.task_id
      where r.worker_id = w.worker_id and r.status = any(${[...ACTIVE_RUN_STATUSES]}::text[])
    ) held on true
    join lateral (
      select count(*) filter (where t.user_id = ${userId})::int as mine, count(*) filter (where t.user_id <> ${userId})::int as theirs
      from attempts a join runs r on r.run_id = a.run_id join tasks t on t.task_id = r.task_id
      where a.worker_id = w.worker_id and a.status = 'RUNNING'
    ) running on true
    where w.worker_id = any(${[...workerIds]}::uuid[])`;
  return rows.map((row) => ({
    worker_id: asString(row["worker_id"], "workers.worker_id"),
    held_runs: asInteger(row["held_runs"], "workers.held_runs"),
    foreign_held_runs: asInteger(row["foreign_held_runs"], "workers.foreign_held_runs"),
    running_attempts: asInteger(row["running_attempts"], "workers.running_attempts"),
    foreign_running_attempts: asInteger(row["foreign_running_attempts"], "workers.foreign_running_attempts"),
  }));
}
