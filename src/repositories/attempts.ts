// Attempts of steps with their lease. Lease comparisons use database time. A run has at most one RUNNING attempt (NG3).
import type { AttemptRecord } from "../domain/entities.ts";
import type { UsageInput } from "../domain/requests.ts";
import type { AttemptStatus, FailureCause, ReleasedBy } from "../domain/vocabulary.ts";
import { asString } from "../lib/decode.ts";
import { jsonParam, type Db, type DbRow } from "./db.ts";
import { decodeAttempt } from "./rows.ts";

export interface NewAttempt {
  runId: string;
  stepId: string;
  workerId: string;
  workerName: string;
  workerVersion: string;
  leaseSeconds: number;
  inputRefs: string[];
}

export async function insertAttempt(db: Db, attempt: NewAttempt): Promise<AttemptRecord> {
  const rows = await db<DbRow[]>`insert into attempts (run_id, step_id, worker_id, worker_name, worker_version, status,
      lease_expires_at, input_refs)
    values (${attempt.runId}, ${attempt.stepId}, ${attempt.workerId}, ${attempt.workerName},
      ${attempt.workerVersion}, 'RUNNING', clock_timestamp() + ${attempt.leaseSeconds} * interval '1 second',
      ${attempt.inputRefs}::text[])
    returning *, false as lease_passed`;
  const row = rows[0];
  if (row === undefined) throw new Error("insert into attempts returned no row");
  return decodeAttempt(row);
}

/** Run and owner of an attempt, read without locks so the caller can lock the run first. */
export async function findAttemptOwner(db: Db, attemptId: string): Promise<{ run_id: string; worker_id: string | null } | null> {
  const rows = await db<DbRow[]>`select run_id, worker_id from attempts where attempt_id = ${attemptId}`;
  const row = rows[0];
  if (row === undefined) return null;
  const workerId = row["worker_id"];
  return { run_id: asString(row["run_id"], "attempts.run_id"), worker_id: typeof workerId === "string" ? workerId : null };
}

/** The attempt without locks; `lease_passed` uses database time. */
export async function findAttempt(db: Db, attemptId: string): Promise<AttemptRecord | null> {
  const rows = await db<DbRow[]>`select a.*, a.lease_expires_at <= clock_timestamp() as lease_passed from attempts a
    where a.attempt_id = ${attemptId}`;
  const row = rows[0];
  return row === undefined ? null : decodeAttempt(row);
}

/** The attempt if its run's task belongs to the user (tenancy by task, never by worker); no locks. */
export async function findAttemptOfUser(db: Db, attemptId: string, userId: string): Promise<AttemptRecord | null> {
  const rows = await db<DbRow[]>`select a.*, a.lease_expires_at <= clock_timestamp() as lease_passed from attempts a
    join runs r on r.run_id = a.run_id join tasks t on t.task_id = r.task_id
    where a.attempt_id = ${attemptId} and t.user_id = ${userId}`;
  const row = rows[0];
  return row === undefined ? null : decodeAttempt(row);
}

export async function lockAttempt(db: Db, attemptId: string): Promise<AttemptRecord | null> {
  const rows = await db<DbRow[]>`select a.*, a.lease_expires_at <= clock_timestamp() as lease_passed from attempts a
    where a.attempt_id = ${attemptId} for update`;
  const row = rows[0];
  return row === undefined ? null : decodeAttempt(row);
}

export async function listAttemptsOfRun(db: Db, runId: string): Promise<AttemptRecord[]> {
  const rows = await db<DbRow[]>`select a.*, a.lease_expires_at <= clock_timestamp() as lease_passed from attempts a
    where a.run_id = ${runId} order by a.started_at, a.attempt_id`;
  return rows.map(decodeAttempt);
}

/** Closed attempts of a step that started before the given attempt, oldest first. */
export async function earlierAttempts(db: Db, runId: string, stepId: string, before: AttemptRecord): Promise<AttemptRecord[]> {
  const rows = await db<DbRow[]>`select a.*, a.lease_expires_at <= clock_timestamp() as lease_passed from attempts a
    where a.run_id = ${runId} and a.step_id = ${stepId} and a.status <> 'RUNNING' and a.attempt_id <> ${before.attempt_id}
      and a.started_at <= ${before.started_at}::timestamptz
    order by a.started_at, a.attempt_id`;
  return rows.map(decodeAttempt);
}

export async function countRunningAttempts(db: Db, runId: string): Promise<number> {
  const rows = await db<DbRow[]>`select count(*)::int as count from attempts where run_id = ${runId} and status = 'RUNNING'`;
  const value = rows[0]?.["count"];
  return typeof value === "number" ? value : 0;
}

/** The run's RUNNING attempt, locked (NG3: there is at most one); null when none runs. */
export async function lockRunningAttemptOfRun(db: Db, runId: string): Promise<AttemptRecord | null> {
  const rows = await db<DbRow[]>`select a.*, a.lease_expires_at <= clock_timestamp() as lease_passed from attempts a
    where a.run_id = ${runId} and a.status = 'RUNNING' for update`;
  const row = rows[0];
  return row === undefined ? null : decodeAttempt(row);
}

export interface AttemptClose {
  status: AttemptStatus;
  workflowVersion: string | null;
  failure: { cause: FailureCause; detail: string } | null;
  usage: UsageInput | null;
  resultMd: string | null;
}

export async function closeAttempt(db: Db, attemptId: string, close: AttemptClose): Promise<void> {
  await db`update attempts set status = ${close.status}, finished_at = clock_timestamp(),
      workflow_version = coalesce(${close.workflowVersion}, workflow_version),
      failure_cause = ${close.failure?.cause ?? null}, failure_detail = ${close.failure?.detail ?? null},
      usage = ${close.usage === null ? null : jsonParam(db, close.usage)}::jsonb, result_md = ${close.resultMd}
    where attempt_id = ${attemptId}`;
}

/** NG4: records who released the run on its cancelled attempt, and why. */
export async function markReleased(db: Db, attemptId: string, by: ReleasedBy, reason: string | null): Promise<void> {
  await db`update attempts set released_by = ${by}, release_reason = ${reason} where attempt_id = ${attemptId}`;
}

export async function storeCompletionResponse(db: Db, attemptId: string, requestHash: string, response: unknown): Promise<void> {
  await db`update attempts set request_hash = ${requestHash}, response = ${jsonParam(db, response)}::jsonb where attempt_id = ${attemptId}`;
}

/** Extends the lease to now + `seconds`; returns the new expiry. */
export async function extendLease(db: Db, attemptId: string, seconds: number): Promise<Date> {
  const rows = await db<DbRow[]>`update attempts set lease_expires_at = clock_timestamp() + ${seconds} * interval '1 second'
    where attempt_id = ${attemptId} returning lease_expires_at`;
  const value = rows[0]?.["lease_expires_at"];
  if (!(value instanceof Date)) throw new Error(`attempt ${attemptId} has no lease`);
  return value;
}

export interface LapsedAttempt {
  attempt_id: string;
  run_id: string;
}

function decodeLapsed(row: DbRow): LapsedAttempt {
  return { attempt_id: asString(row["attempt_id"], "attempts.attempt_id"), run_id: asString(row["run_id"], "attempts.run_id") };
}

/** RUNNING attempts whose lease has passed, optionally limited to runs or to the runs of a user's tasks. */
export async function findLapsedAttempts(
  db: Db,
  filter: { runIds?: readonly string[]; userId?: string; taskId?: string },
  limit: number,
): Promise<LapsedAttempt[]> {
  const runIds = filter.runIds === undefined ? null : [...filter.runIds];
  const rows = await db<DbRow[]>`select a.attempt_id, a.run_id from attempts a
    join runs r on r.run_id = a.run_id join tasks t on t.task_id = r.task_id
    where a.status = 'RUNNING' and a.lease_expires_at <= clock_timestamp()
      and (${runIds}::uuid[] is null or a.run_id = any(${runIds}::uuid[]))
      and (${filter.userId ?? null}::uuid is null or t.user_id = ${filter.userId ?? null}::uuid)
      and (${filter.taskId ?? null}::uuid is null or t.task_id = ${filter.taskId ?? null}::uuid)
    order by a.lease_expires_at limit ${limit}`;
  return rows.map(decodeLapsed);
}
