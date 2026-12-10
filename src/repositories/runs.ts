// Runs. Every mutation of a run happens after `lockRun` in the same transaction (protocol §13).
import type { BranchRecord, IntentRecord, PendingMergeRecord, RunRecord, WorkspaceRecord } from "../domain/entities.ts";
import type { LimitsInput } from "../domain/requests.ts";
import type { RunReason, RunStatus } from "../domain/vocabulary.ts";
import { jsonParam, type Db, type DbRow } from "./db.ts";
import { decodeRun } from "./rows.ts";

export interface NewRun {
  taskId: string;
  workflowSlug: string;
  workflowVersion: string;
  workflowHash: string;
  stageCount: number;
  limits: LimitsInput;
}

export async function insertRun(db: Db, run: NewRun): Promise<RunRecord> {
  const rows = await db<DbRow[]>`insert into runs (task_id, status, workflow_slug, workflow_version, workflow_hash, stage_count,
      step_attempts, max_plan_steps, max_replans, step_timeout_minutes)
    values (${run.taskId}, 'RUNNING', ${run.workflowSlug}, ${run.workflowVersion}, ${run.workflowHash}, ${run.stageCount},
      ${run.limits.step_attempts}, ${run.limits.max_plan_steps}, ${run.limits.max_replans}, ${run.limits.step_timeout_minutes})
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
    where task_id = ${taskId} and status in ('RUNNING', 'WAITING_FOR_HITL', 'CANCELLING')`;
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

export async function setRunWorkspace(db: Db, runId: string, workspace: WorkspaceRecord): Promise<void> {
  await db`update runs set workspace = ${jsonParam(db, workspace)}::jsonb, integration_head = ${workspace.base_commit}, intent = null
    where run_id = ${runId}`;
}

export async function setRunIntent(db: Db, runId: string, intent: IntentRecord): Promise<void> {
  await db`update runs set intent = ${jsonParam(db, intent)}::jsonb where run_id = ${runId}`;
}

export async function setPendingMerge(db: Db, runId: string, pending: PendingMergeRecord | null): Promise<void> {
  await db`update runs set pending_merge = ${pending === null ? null : jsonParam(db, pending)}::jsonb where run_id = ${runId}`;
}

/** Records a merge: new integration head, no pending merge. */
export async function advanceIntegrationHead(db: Db, runId: string, head: string): Promise<void> {
  await db`update runs set integration_head = ${head}, pending_merge = null where run_id = ${runId}`;
}

export async function setBranchDelivered(db: Db, runId: string, branch: BranchRecord): Promise<void> {
  await db`update runs set branch_delivered = ${jsonParam(db, branch)}::jsonb, reason = 'BRANCH_DELIVERED' where run_id = ${runId}`;
}

/** Increments `replans_used` and returns the new value. */
export async function takeReplan(db: Db, runId: string): Promise<number> {
  const rows = await db<DbRow[]>`update runs set replans_used = replans_used + 1 where run_id = ${runId} returning replans_used`;
  const value = rows[0]?.["replans_used"];
  if (typeof value !== "number") throw new Error(`run ${runId} has no replan counter`);
  return value;
}

export async function setMergeFailures(db: Db, runId: string, count: number): Promise<void> {
  await db`update runs set merge_failures = ${count} where run_id = ${runId}`;
}

/** Reserves `count` consecutive step ordinals and returns the first. */
export async function reserveOrdinals(db: Db, runId: string, count: number): Promise<number> {
  const rows = await db<DbRow[]>`update runs set next_ordinal = next_ordinal + ${count} where run_id = ${runId}
    returning next_ordinal - ${count}::int as first`;
  const value = rows[0]?.["first"];
  if (typeof value !== "number") throw new Error(`run ${runId} has no ordinal counter`);
  return value;
}

export async function insertExclusion(db: Db, runId: string, workerId: string): Promise<void> {
  await db`insert into run_worker_exclusions (run_id, worker_id) values (${runId}, ${workerId}) on conflict do nothing`;
}

export async function insertEvent(db: Db, runId: string, kind: string, payload: Record<string, unknown>): Promise<void> {
  await db`insert into events (run_id, kind, payload) values (${runId}, ${kind}, ${jsonParam(db, payload)}::jsonb)`;
}
