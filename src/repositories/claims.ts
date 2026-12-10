// Claim candidate selection (O8, protocol §7 and §13).
import type { RunRecord } from "../domain/entities.ts";
import type { WorkerMode } from "../domain/vocabulary.ts";
import type { Db, DbRow } from "./db.ts";
import { decodeRun } from "./rows.ts";

/**
 * Locks the best run with claimable work for the worker, skipping runs other transactions hold (SKIP LOCKED) and runs
 * that excluded the worker. Order: task priority, earlier run start. Personal mode only sees the worker's user's tasks.
 */
export async function lockClaimCandidate(
  db: Db,
  worker: { workerId: string; userId: string; mode: WorkerMode },
  skipRunIds: readonly string[],
): Promise<RunRecord | null> {
  const personal = worker.mode === "personal";
  const rows = await db<DbRow[]>`select r.* from runs r join tasks t on t.task_id = r.task_id
    where r.status = 'RUNNING'
      and (not ${personal}::boolean or t.user_id = ${worker.userId}::uuid)
      and not (r.run_id = any(${[...skipRunIds]}::uuid[]))
      and not exists (select 1 from run_worker_exclusions e where e.run_id = r.run_id and e.worker_id = ${worker.workerId}::uuid)
      and (exists (select 1 from steps s where s.run_id = r.run_id and s.status = 'READY')
        or (exists (select 1 from steps s where s.run_id = r.run_id and s.merge_state = 'PENDING')
          and not exists (select 1 from attempts a where a.run_id = r.run_id and a.kind = 'MERGE' and a.status = 'RUNNING')))
    order by case t.priority when 'high' then 0 when 'medium' then 1 else 2 end, r.started_at, r.run_id
    limit 1
    for update of r skip locked`;
  const row = rows[0];
  return row === undefined ? null : decodeRun(row);
}
