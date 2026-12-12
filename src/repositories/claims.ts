// Claim candidate selection (NG1, NG3, NG8, O8, protocol §7 and §13). Candidates are locked with FOR UPDATE SKIP
// LOCKED, so a claim never waits on another transaction that holds the run. A candidate is a RUNNING run with a READY
// step and no RUNNING attempt (one step of a run at a time).
import type { RunRecord } from "../domain/entities.ts";
import type { WorkerMode } from "../domain/vocabulary.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeRun } from "./rows.ts";

/** Locks the best run the worker holds that has claimable work. Order: task priority, earlier run start. */
export async function lockHeldCandidate(db: Db, workerId: string, skipRunIds: readonly string[]): Promise<RunRecord | null> {
  const rows = await db<DbRow[]>`select r.* from runs r join tasks t on t.task_id = r.task_id
    where r.status = 'RUNNING' and r.worker_id = ${workerId}
      and not (r.run_id = any(${[...skipRunIds]}::uuid[]))
      and exists (select 1 from steps s where s.run_id = r.run_id and s.status = 'READY')
      and not exists (select 1 from attempts a where a.run_id = r.run_id and a.status = 'RUNNING')
    order by case t.priority when 'high' then 0 when 'medium' then 1 else 2 end, r.started_at, r.run_id
    limit 1
    for update of r skip locked`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}

/**
 * Locks the best run no worker holds that has claimable work. Order: task priority, earlier run start. Personal mode
 * only sees the worker's user's tasks.
 */
export async function lockUnheldCandidate(db: Db, worker: { userId: string; mode: WorkerMode }, skipRunIds: readonly string[]): Promise<RunRecord | null> {
  const personal = worker.mode === "personal";
  const rows = await db<DbRow[]>`select r.* from runs r join tasks t on t.task_id = r.task_id
    where r.status = 'RUNNING' and r.worker_id is null
      and (not ${personal}::boolean or t.user_id = ${worker.userId}::uuid)
      and not (r.run_id = any(${[...skipRunIds]}::uuid[]))
      and exists (select 1 from steps s where s.run_id = r.run_id and s.status = 'READY')
      and not exists (select 1 from attempts a where a.run_id = r.run_id and a.status = 'RUNNING')
    order by case t.priority when 'high' then 0 when 'medium' then 1 else 2 end, r.started_at, r.run_id
    limit 1
    for update of r skip locked`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}
